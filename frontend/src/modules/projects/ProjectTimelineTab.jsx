import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useParams, useOutletContext, useNavigate, Link } from 'react-router-dom';
import projectsService from '../../services/projectsService';
import { taskService } from '../tasks/services/taskService';
import { TASK_STATUS } from '../tasks/constants/taskEnums';
import CreateTaskModal from '../tasks/components/CreateTaskModal';
import TaskDetailDrawer from '../tasks/components/TaskDetailDrawer';
import ErrorState from '../design-system/components/ErrorState';
import Modal from '../design-system/components/Modal';
import { authService, getApiErrorMessage } from '../../services/api';
import { canWriteInProject } from '../roles-permissions/constants/roleDefinitions';
import {
  buildTimelineGroups,
  calculateItemGeometry,
  computeTimelineWindow,
  formatFullDate,
  formatShortDate,
} from './utils/timelineHelpers';

/**
 * Screen 42: Project Timeline Tab
 * Visual Reference: Stitch Screen 42 (`1a5e5014c3e54ac29d41a048e03f7a17`)
 * Route: `/workspace/projects/:id/timeline`
 */
export const ProjectTimelineTab = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const context = useOutletContext();
  const projectFromContext = context?.project;
  const onProjectUpdated = context?.onProjectUpdated;
  const taskSyncVersion = context?.taskSyncVersion || 0;
  const projectId = projectFromContext?.id || id;
  const currentUser = authService.getCurrentUserSync();

  const [timelineData, setTimelineData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isRetrying, setIsRetrying] = useState(false);
  const [error, setError] = useState(null);

  // View & Navigation Controls
  const [viewMode, setViewMode] = useState('gantt'); // 'gantt' | 'list'
  const [granularity, setGranularity] = useState('week'); // 'day' | 'week' | 'month'
  const [windowOffset, setWindowOffset] = useState(0);
  const [anchorToday, setAnchorToday] = useState(false);

  // Filters
  const [typeFilter, setTypeFilter] = useState('all'); // 'all' | 'milestone' | 'task' | 'ticket'
  const [statusFilter, setStatusFilter] = useState('all');
  const [assigneeFilter, setAssigneeFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState({});

  // Detail & Create Modals/Drawers
  const [selectedTask, setSelectedTask] = useState(null);
  const [selectedMilestone, setSelectedMilestone] = useState(null);
  const [isCreateChoiceOpen, setIsCreateChoiceOpen] = useState(false);
  const [isCreateTaskOpen, setIsCreateTaskOpen] = useState(false);
  const [isCreateMilestoneOpen, setIsCreateMilestoneOpen] = useState(false);

  // Milestone Create / Edit form state
  const [msTitle, setMsTitle] = useState('');
  const [msDescription, setMsDescription] = useState('');
  const [msDueDate, setMsDueDate] = useState('');
  const [msStatus, setMsStatus] = useState('planned');
  const [msProgress, setMsProgress] = useState(0);
  const [msSaving, setMsSaving] = useState(false);
  const [msError, setMsError] = useState(null);

  const hasMountedSyncRef = useRef(false);

  const fetchTimeline = useCallback(async ({ silent = false } = {}) => {
    if (!projectId) return;
    try {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      const data = await projectsService.getProjectTimeline(projectId);
      setTimelineData(data);
    } catch (err) {
      console.error('Failed to load project timeline:', err);
      if (!silent) {
        setError(err);
      }
    } finally {
      if (!silent) {
        setLoading(false);
        setIsRetrying(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    hasMountedSyncRef.current = false;
    fetchTimeline();
  }, [fetchTimeline]);

  useEffect(() => {
    if (!hasMountedSyncRef.current) {
      hasMountedSyncRef.current = true;
      return;
    }
    fetchTimeline({ silent: true });
  }, [taskSyncVersion, fetchTimeline]);

  const project = timelineData?.project || projectFromContext;
  const sprints = timelineData?.sprints || [];
  const milestones = timelineData?.milestones || [];
  const tasks = timelineData?.tasks || [];
  const tickets = timelineData?.tickets || [];

  const canWrite =
    typeof timelineData?.can_write === 'boolean'
      ? timelineData.can_write
      : canWriteInProject(currentUser, project);

  const activeSprint = useMemo(() => {
    if (!sprints.length) return null;
    return sprints.find((s) => String(s.status).toLowerCase() === 'active') || sprints[0];
  }, [sprints]);

  const assigneeOptions = useMemo(() => {
    const map = new Map();
    const addPerson = (u) => {
      if (u?.id && !map.has(u.id)) {
        map.set(u.id, u.full_name || u.display_name || u.email || 'Member');
      }
    };
    (project?.members || []).forEach((m) => addPerson(m.user));
    if (project?.lead) addPerson(project.lead);
    milestones.forEach((m) => addPerson(m.owner));
    tasks.forEach((t) => addPerson(t.assignee));
    tickets.forEach((tk) => addPerson(tk.assignee));
    return Array.from(map.entries()).map(([uid, name]) => ({ id: uid, name }));
  }, [project, milestones, tasks, tickets]);

  const timelineWindow = useMemo(
    () =>
      computeTimelineWindow({
        project,
        sprints,
        milestones,
        tasks,
        tickets,
        granularity,
        windowOffset,
        anchorToday,
      }),
    [project, sprints, milestones, tasks, tickets, granularity, windowOffset, anchorToday]
  );

  const groups = useMemo(
    () =>
      buildTimelineGroups({
        milestones,
        tasks,
        tickets,
        statusFilter,
        assigneeFilter,
        typeFilter,
        search: searchQuery,
      }),
    [milestones, tasks, tickets, statusFilter, assigneeFilter, typeFilter, searchQuery]
  );

  const summaryStats = useMemo(() => {
    const allItems = [
      ...milestones.map((m) => ({ item: m, kind: 'milestone' })),
      ...tasks.map((t) => ({ item: t, kind: 'task' })),
      ...tickets.map((tk) => ({ item: tk, kind: 'ticket' })),
    ];
    let scheduledCount = 0;
    let unscheduledCount = 0;
    let overdueCount = 0;
    for (const { item, kind } of allItems) {
      const geo = calculateItemGeometry(
        item,
        kind,
        timelineWindow.windowStart,
        timelineWindow.windowEnd
      );
      if (geo.hasTargetDate) scheduledCount += 1;
      else unscheduledCount += 1;
      if (geo.isOverdue) overdueCount += 1;
    }
    const nextTarget =
      activeSprint?.end_date ||
      project?.target_date ||
      milestones.find((m) => m.due_date && String(m.status).toLowerCase() !== 'completed')?.due_date ||
      null;

    return {
      totalItems: allItems.length,
      scheduledCount,
      unscheduledCount,
      milestonesCount: milestones.length,
      overdueCount,
      nextTargetLabel: nextTarget ? formatFullDate(nextTarget) : 'Not set',
    };
  }, [milestones, tasks, tickets, timelineWindow, activeSprint, project]);

  const toggleGroupCollapse = (groupId) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  };

  const handleJumpToToday = () => {
    setAnchorToday(true);
    setWindowOffset(0);
  };

  const handleGranularityChange = (nextGranularity) => {
    setGranularity(nextGranularity);
    setWindowOffset(0);
  };

  const handleItemClick = (item, kind) => {
    if (kind === 'ticket') {
      navigate(`/workspace/tickets/${item.id}`);
      return;
    }
    if (kind === 'task') {
      setSelectedTask(item);
      return;
    }
    if (kind === 'milestone') {
      setSelectedMilestone(item);
      setMsStatus(item.status || 'planned');
      setMsProgress(item.progress_pct ?? 0);
      setMsError(null);
    }
  };

  const openCreateMilestoneModal = () => {
    setMsTitle('');
    setMsDescription('');
    setMsDueDate('');
    setMsStatus('planned');
    setMsProgress(0);
    setMsError(null);
    setIsCreateChoiceOpen(false);
    setIsCreateMilestoneOpen(true);
  };

  const handleCreateMilestoneSubmit = async (e) => {
    e.preventDefault();
    if (!msTitle.trim()) {
      setMsError('Milestone title is required.');
      return;
    }
    try {
      setMsSaving(true);
      setMsError(null);
      await projectsService.createProjectMilestone(projectId, {
        title: msTitle.trim(),
        description: msDescription.trim() || null,
        due_date: msDueDate ? new Date(`${msDueDate}T00:00:00Z`).toISOString() : null,
        status: msStatus,
        progress_pct: Number(msProgress || 0),
      });
      setIsCreateMilestoneOpen(false);
      await fetchTimeline({ silent: true });
      onProjectUpdated?.();
    } catch (err) {
      setMsError(getApiErrorMessage(err, 'Failed to create milestone'));
    } finally {
      setMsSaving(false);
    }
  };

  const handleUpdateMilestoneSubmit = async (e) => {
    e.preventDefault();
    if (!selectedMilestone) return;
    try {
      setMsSaving(true);
      setMsError(null);
      await projectsService.updateProjectMilestone(projectId, selectedMilestone.id, {
        status: msStatus,
        progress_pct: Number(msProgress || 0),
      });
      setSelectedMilestone(null);
      await fetchTimeline({ silent: true });
      onProjectUpdated?.();
    } catch (err) {
      setMsError(getApiErrorMessage(err, 'Failed to update milestone'));
    } finally {
      setMsSaving(false);
    }
  };

  const getInitials = (person) => {
    const name = person?.full_name || person?.display_name || '';
    if (!name) return '—';
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return name.slice(0, 2).toUpperCase();
  };

  const getItemCode = (item, kind) => {
    if (kind === 'milestone') return 'MILESTONE';
    if (kind === 'ticket') return item.ticket_number || 'TICKET';
    return item.task_number || 'TASK';
  };

  const getItemAssignee = (item, kind) => (kind === 'milestone' ? item.owner : item.assignee);

  const hasActiveFilters =
    typeFilter !== 'all' ||
    statusFilter !== 'all' ||
    assigneeFilter !== 'all' ||
    searchQuery.trim() !== '';

  if (loading) {
    return (
      <div className="bg-surface-card rounded-xl border border-border-subtle p-6 space-y-4 animate-pulse">
        <div className="h-10 bg-canvas-lavender rounded-lg w-full" />
        <div className="space-y-3 pt-2">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-12 bg-canvas-lavender/60 rounded-lg w-full" />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <ErrorState
        variant={error?.cause === 'network' ? 'network' : '500'}
        title="Unable to Load Project Timeline"
        description={getApiErrorMessage(error, 'Failed to fetch authorized timeline items.')}
        onRetry={() => {
          setIsRetrying(true);
          fetchTimeline();
        }}
        isRetrying={isRetrying}
      />
    );
  }

  const totalFilteredItems = groups.reduce((sum, g) => sum + g.items.length, 0);

  return (
    <div className="flex flex-col gap-space-md">
      {/* 1. Timeline Toolbar (Stitch Prompt 26) */}
      <div className="bg-surface-card rounded-xl p-space-md shadow-sm border border-border-subtle/50 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-space-md">
          {/* Left: View Switcher + Date Range Navigator + Granularity */}
          <div className="flex flex-wrap items-center gap-space-sm">
            <div className="flex items-center p-1 bg-canvas-main rounded-lg border border-border-subtle">
              <button
                type="button"
                onClick={() => setViewMode('gantt')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label-md text-label-md transition-all cursor-pointer ${
                  viewMode === 'gantt'
                    ? 'bg-surface-card text-primary shadow-xs font-bold'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                <span className="material-symbols-outlined text-[16px]">waterfall_chart</span>
                <span>Gantt View</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('list')}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label-md text-label-md transition-all cursor-pointer ${
                  viewMode === 'list'
                    ? 'bg-surface-card text-primary shadow-xs font-bold'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                <span className="material-symbols-outlined text-[16px]">view_list</span>
                <span>List View</span>
              </button>
            </div>

            {/* Date Navigation */}
            <div className="flex items-center gap-1 bg-canvas-main px-2 py-1 rounded-lg border border-border-subtle text-label-md">
              <button
                type="button"
                onClick={() => setWindowOffset((o) => o - 1)}
                aria-label="Previous date window"
                className="p-1 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">chevron_left</span>
              </button>
              <span className="material-symbols-outlined text-[16px] text-text-muted ml-1">calendar_month</span>
              <span className="text-text-primary font-medium px-1.5 text-xs">{timelineWindow.rangeLabel}</span>
              {activeSprint && (
                <span className="px-2 py-0.5 rounded bg-primary-fixed text-primary font-bold text-[10px]">
                  {activeSprint.name}
                </span>
              )}
              <button
                type="button"
                onClick={() => setWindowOffset((o) => o + 1)}
                aria-label="Next date window"
                className="p-1 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">chevron_right</span>
              </button>
            </div>

            {/* Granularity */}
            <div className="flex items-center p-1 bg-canvas-main rounded-lg border border-border-subtle text-label-sm">
              {['day', 'week', 'month'].map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => handleGranularityChange(g)}
                  className={`px-2.5 py-1 rounded capitalize transition-all cursor-pointer ${
                    granularity === g
                      ? 'bg-surface-card text-text-primary font-bold shadow-xs'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  {g}
                </button>
              ))}
            </div>
          </div>

          {/* Right: Jump to Today, Filters, Create CTA */}
          <div className="flex flex-wrap items-center gap-space-sm">
            <button
              type="button"
              onClick={handleJumpToToday}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-canvas-main hover:bg-canvas-lavender border border-border-subtle text-text-primary font-label-sm text-xs transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[15px] text-status-resolved">today</span>
              <span>Jump to Today</span>
            </button>

            <div className="relative">
              <span className="material-symbols-outlined absolute left-2.5 top-2 text-text-muted text-[15px]">search</span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search timeline..."
                className="h-8 pl-8 pr-3 w-40 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>

            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              aria-label="Filter by item type"
              className="h-8 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none cursor-pointer"
            >
              <option value="all">All Items</option>
              <option value="milestone">Milestones</option>
              <option value="task">Tasks</option>
              <option value="ticket">Tickets</option>
            </select>

            <select
              value={assigneeFilter}
              onChange={(e) => setAssigneeFilter(e.target.value)}
              aria-label="Filter by assignee"
              className="h-8 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none cursor-pointer max-w-[150px]"
            >
              <option value="all">All Assignees</option>
              <option value="unassigned">Unassigned</option>
              {assigneeOptions.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by status"
              className="h-8 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none cursor-pointer"
            >
              <option value="all">Status: All</option>
              <option value="todo">To Do / Planned</option>
              <option value="in_progress">In Progress</option>
              <option value="done">Done / Completed</option>
              <option value="overdue">Overdue / Breached</option>
            </select>

            {canWrite && (
              <button
                type="button"
                onClick={() => setIsCreateChoiceOpen(true)}
                className="flex items-center gap-1 px-3.5 py-1.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md shadow-sm transition-all cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">add</span>
                <span>Milestone / Task</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 2. Empty Project or Empty Filter Results */}
      {summaryStats.totalItems === 0 ? (
        <div className="bg-surface-card rounded-xl p-12 border border-border-subtle text-center flex flex-col items-center justify-center">
          <div className="w-14 h-14 rounded-2xl bg-canvas-lavender text-primary flex items-center justify-center mb-4">
            <span className="material-symbols-outlined text-[30px]">calendar_today</span>
          </div>
          <h3 className="font-headline-sm text-headline-sm text-text-primary mb-1">
            No timeline items in this project yet
          </h3>
          <p className="font-body-sm text-text-secondary max-w-md mb-5">
            Create milestones or tasks with target dates, or link tickets to visualize delivery schedules and SLA deadlines here.
          </p>
          {canWrite && (
            <button
              type="button"
              onClick={() => setIsCreateChoiceOpen(true)}
              className="px-4 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center gap-1.5 shadow-sm cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              <span>Create Milestone or Task</span>
            </button>
          )}
        </div>
      ) : totalFilteredItems === 0 ? (
        <div className="bg-surface-card rounded-xl p-10 border border-border-subtle text-center flex flex-col items-center justify-center">
          <span className="material-symbols-outlined text-[36px] text-text-muted mb-2">filter_alt_off</span>
          <h3 className="font-headline-sm text-headline-sm text-text-primary mb-1">
            No items match your active filters
          </h3>
          <p className="font-body-sm text-text-secondary mb-4">
            Adjust or clear your status, assignee, type, or search filters to view timeline items.
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                setTypeFilter('all');
                setStatusFilter('all');
                setAssigneeFilter('all');
                setSearchQuery('');
              }}
              className="px-4 py-1.5 rounded-lg border border-border-subtle bg-canvas-main hover:bg-canvas-lavender text-xs font-semibold text-text-primary cursor-pointer"
            >
              Clear Filters
            </button>
          )}
        </div>
      ) : viewMode === 'gantt' ? (
        /* 3A. Gantt Matrix View */
        <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle/50 overflow-hidden flex flex-col">
          <div className="flex w-full overflow-x-auto min-h-[360px] relative">
            {/* LEFT PANE: Hierarchy */}
            <div className="w-[380px] flex-shrink-0 bg-surface-sidebar z-20 border-r border-border-subtle flex flex-col">
              <div className="h-12 px-space-md bg-canvas-lavender/70 flex items-center justify-between text-text-muted font-label-sm text-label-sm tracking-wider uppercase select-none border-b border-border-subtle">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[16px]">account_tree</span>
                  <span>Task & Milestone Name</span>
                </div>
                <div className="flex items-center gap-5 pr-1">
                  <span>Schedule</span>
                  <span>Assignee</span>
                </div>
              </div>

              <div className="flex flex-col font-body-md text-body-md">
                {groups.map((group) => {
                  const isCollapsed = Boolean(collapsedGroups[group.id]);
                  return (
                    <div key={group.id} className="flex flex-col">
                      <button
                        type="button"
                        onClick={() => toggleGroupCollapse(group.id)}
                        className="h-11 px-space-md bg-surface-card flex items-center justify-between hover:bg-canvas-lavender/40 transition-colors border-b border-border-subtle/40 text-left cursor-pointer w-full"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="material-symbols-outlined text-[18px] text-text-muted">
                            {isCollapsed ? 'keyboard_arrow_right' : 'keyboard_arrow_down'}
                          </span>
                          <span className="material-symbols-outlined text-[18px] text-primary">{group.icon}</span>
                          <span className="font-headline-sm text-[13px] font-bold text-text-primary truncate">
                            {group.title}
                          </span>
                          <span className="text-[11px] text-text-muted font-medium">({group.items.length})</span>
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-status-resolved/10 text-status-resolved font-label-sm text-label-sm font-semibold">
                          {group.progressPct}%
                        </span>
                      </button>

                      {!isCollapsed &&
                        group.items.map((item) => {
                          const geo = calculateItemGeometry(
                            item,
                            group.kind,
                            timelineWindow.windowStart,
                            timelineWindow.windowEnd
                          );
                          const assignee = getItemAssignee(item, group.kind);
                          const code = getItemCode(item, group.kind);

                          return (
                            <button
                              key={`${group.kind}-${item.id}`}
                              type="button"
                              onClick={() => handleItemClick(item, group.kind)}
                              className="h-12 pl-8 pr-space-md bg-surface-sidebar hover:bg-canvas-lavender/60 flex items-center justify-between border-b border-border-subtle/30 transition-colors text-left cursor-pointer w-full"
                            >
                              <div className="flex items-center gap-2 min-w-0 pr-2">
                                {group.kind === 'milestone' ? (
                                  <span className="material-symbols-outlined text-[16px] text-amber-500 shrink-0">
                                    diamond
                                  </span>
                                ) : group.kind === 'ticket' ? (
                                  <span
                                    className={`material-symbols-outlined text-[16px] shrink-0 ${
                                      geo.isOverdue
                                        ? 'text-severity-blocker'
                                        : geo.isDone
                                        ? 'text-status-resolved'
                                        : 'text-status-open'
                                    }`}
                                  >
                                    confirmation_number
                                  </span>
                                ) : (
                                  <span
                                    className={`material-symbols-outlined text-[16px] shrink-0 ${
                                      geo.isDone
                                        ? 'text-status-resolved'
                                        : geo.isOverdue
                                        ? 'text-severity-blocker'
                                        : 'text-text-muted'
                                    }`}
                                  >
                                    {geo.isDone ? 'check_circle' : 'radio_button_unchecked'}
                                  </span>
                                )}
                                <span
                                  className={`font-mono text-[11px] shrink-0 ${
                                    geo.isOverdue ? 'text-severity-blocker font-bold' : 'text-text-muted'
                                  }`}
                                >
                                  {code}
                                </span>
                                <span className="font-body-sm text-[13px] text-text-primary truncate hover:text-primary">
                                  {item.title}
                                </span>
                              </div>
                              <div className="flex items-center gap-4 flex-shrink-0">
                                <span
                                  className={`font-body-sm text-[11px] ${
                                    !geo.hasTargetDate
                                      ? 'text-text-muted italic'
                                      : geo.isOverdue
                                      ? 'text-severity-blocker font-semibold'
                                      : 'text-text-muted'
                                  }`}
                                >
                                  {geo.durationLabel}
                                </span>
                                <div
                                  className="w-6 h-6 rounded-full bg-primary-fixed text-primary font-bold text-[10px] flex items-center justify-center"
                                  title={assignee?.full_name || 'Unassigned'}
                                >
                                  {getInitials(assignee)}
                                </div>
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* RIGHT PANE: Dynamic Gantt Grid */}
            <div className="flex-1 min-w-[700px] relative bg-surface-card overflow-hidden">
              {/* Time Axis Header */}
              <div
                className="h-12 bg-canvas-lavender/70 grid text-center font-label-sm text-label-sm text-text-secondary select-none border-b border-border-subtle"
                style={{ gridTemplateColumns: `repeat(${timelineWindow.columns.length}, minmax(0, 1fr))` }}
              >
                {timelineWindow.columns.map((col) => (
                  <div
                    key={col.key}
                    className={`flex flex-col justify-center py-1 border-r border-border-subtle/40 ${
                      col.isToday ? 'bg-primary-fixed/25 relative' : ''
                    }`}
                  >
                    <span className={col.isToday ? 'text-primary font-bold text-[11px]' : 'text-text-muted text-[11px]'}>
                      {col.label}
                    </span>
                    <span className={col.isToday ? 'font-bold text-primary text-[11px]' : 'font-bold text-text-primary text-[11px]'}>
                      {col.subLabel}
                    </span>
                  </div>
                ))}
              </div>

              {/* Grid Body */}
              <div className="relative flex flex-col">
                {/* Background column grid lines */}
                <div
                  className="absolute inset-0 grid pointer-events-none"
                  style={{ gridTemplateColumns: `repeat(${timelineWindow.columns.length}, minmax(0, 1fr))` }}
                >
                  {timelineWindow.columns.map((col) => (
                    <div
                      key={col.key}
                      className={`border-r border-border-subtle/30 h-full ${
                        col.isToday ? 'bg-primary-fixed/10' : ''
                      }`}
                    />
                  ))}
                </div>

                {/* Real Today indicator line when Today falls within current window */}
                {timelineWindow.todayOffsetPct !== null && (
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-severity-blocker z-10 pointer-events-none"
                    style={{ left: `${timelineWindow.todayOffsetPct}%` }}
                  >
                    <span className="absolute -top-0 -translate-x-1/2 px-2 py-0.5 rounded-b bg-severity-blocker text-white font-label-sm text-[10px] font-bold whitespace-nowrap shadow-xs">
                      Today {formatShortDate(new Date())}
                    </span>
                  </div>
                )}

                {groups.map((group) => {
                  const isCollapsed = Boolean(collapsedGroups[group.id]);
                  return (
                    <div key={group.id} className="flex flex-col">
                      {/* Group summary bar row */}
                      <div className="h-11 bg-surface-card/40 border-b border-border-subtle/40 flex items-center px-4 relative">
                        <div className="w-full h-1.5 bg-surface-container rounded-full overflow-hidden max-w-md opacity-70">
                          <div
                            className="h-full bg-status-resolved rounded-full transition-all"
                            style={{ width: `${group.progressPct}%` }}
                          />
                        </div>
                      </div>

                      {!isCollapsed &&
                        group.items.map((item) => {
                          const geo = calculateItemGeometry(
                            item,
                            group.kind,
                            timelineWindow.windowStart,
                            timelineWindow.windowEnd
                          );
                          const code = getItemCode(item, group.kind);

                          return (
                            <div
                              key={`${group.kind}-bar-${item.id}`}
                              className="h-12 border-b border-border-subtle/30 flex items-center px-4 relative"
                            >
                              {!geo.hasTargetDate ? (
                                <button
                                  type="button"
                                  onClick={() => handleItemClick(item, group.kind)}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-dashed border-border-subtle bg-canvas-main/80 text-text-muted hover:text-primary hover:border-primary/40 text-[11px] font-medium cursor-pointer transition-colors"
                                >
                                  <span className="material-symbols-outlined text-[14px]">event_busy</span>
                                  <span>Unscheduled — No target date</span>
                                </button>
                              ) : !geo.isVisibleInWindow ? (
                                <button
                                  type="button"
                                  onClick={() => handleItemClick(item, group.kind)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-canvas-lavender/70 text-text-secondary text-[11px] hover:text-primary cursor-pointer"
                                >
                                  <span className="material-symbols-outlined text-[13px]">
                                    {geo.clippedLeft ? 'arrow_back' : 'arrow_forward'}
                                  </span>
                                  <span>
                                    {geo.clippedLeft ? 'Earlier:' : 'Later:'} {formatFullDate(geo.endDate)}
                                  </span>
                                </button>
                              ) : group.kind === 'milestone' ? (
                                <button
                                  type="button"
                                  onClick={() => handleItemClick(item, group.kind)}
                                  style={{ left: `${geo.leftPct}%` }}
                                  className={`absolute -translate-x-1/2 flex items-center gap-1.5 px-3 py-1 rounded-full text-label-sm font-bold shadow-xs cursor-pointer transition-transform hover:scale-105 ${
                                    geo.isDone
                                      ? 'bg-status-resolved/15 text-status-resolved border border-status-resolved/30'
                                      : geo.isOverdue
                                      ? 'bg-severity-blocker/15 text-severity-blocker border border-severity-blocker/40'
                                      : 'bg-amber-500/15 text-amber-700 border border-amber-500/30'
                                  }`}
                                  title={`${item.title} (${formatFullDate(geo.endDate)})`}
                                >
                                  <span className="material-symbols-outlined text-[14px]">diamond</span>
                                  <span className="max-w-[160px] truncate">{item.title}</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleItemClick(item, group.kind)}
                                  style={{ left: `${geo.leftPct}%`, width: `${geo.widthPct}%` }}
                                  className={`absolute h-7 rounded-lg px-2.5 flex items-center justify-between gap-1.5 text-label-sm font-semibold shadow-xs cursor-pointer transition-all hover:brightness-95 overflow-hidden ${
                                    geo.isDone
                                      ? 'bg-status-resolved/20 text-status-resolved border border-status-resolved/35'
                                      : geo.isOverdue
                                      ? 'bg-severity-blocker/20 text-severity-blocker border border-severity-blocker/45'
                                      : group.kind === 'ticket'
                                      ? 'bg-amber-500/15 text-amber-800 border border-amber-500/35'
                                      : 'bg-primary-fixed text-primary border border-primary/25'
                                  }`}
                                  title={`${code}: ${item.title} (${geo.durationLabel})`}
                                >
                                  <div className="flex items-center gap-1 min-w-0">
                                    <span className="material-symbols-outlined text-[14px] shrink-0">
                                      {geo.isDone
                                        ? 'check_circle'
                                        : geo.isOverdue
                                        ? 'warning'
                                        : group.kind === 'ticket'
                                        ? 'confirmation_number'
                                        : 'schedule'}
                                    </span>
                                    <span className="truncate text-[11px]">
                                      {code} • {item.title}
                                    </span>
                                  </div>
                                  <span className="text-[10px] opacity-80 shrink-0">{geo.progressPct}%</span>
                                </button>
                              )}
                            </div>
                          );
                        })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Legend & Real Summary Footer */}
          <div className="px-space-md py-3 bg-canvas-main/70 border-t border-border-subtle flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-4 text-text-secondary">
              <span className="font-semibold text-text-muted uppercase text-[11px]">Legend:</span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-status-resolved" /> Done
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-btn-primary" /> In Progress
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-severity-blocker" /> Overdue / SLA Breached
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rotate-45 bg-amber-500 inline-block" /> Milestone
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-1 rounded-md bg-surface-card border border-border-subtle text-text-primary font-medium">
                {summaryStats.scheduledCount} Scheduled
              </span>
              {summaryStats.unscheduledCount > 0 && (
                <span className="px-2.5 py-1 rounded-md bg-surface-card border border-border-subtle text-text-muted font-medium">
                  {summaryStats.unscheduledCount} Unscheduled
                </span>
              )}
              <span className="px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-800 font-medium">
                {summaryStats.milestonesCount} Milestones
              </span>
              {summaryStats.overdueCount > 0 && (
                <span className="px-2.5 py-1 rounded-md bg-red-50 border border-red-200 text-severity-blocker font-semibold">
                  {summaryStats.overdueCount} Overdue / Breached
                </span>
              )}
              <span className="px-2.5 py-1 rounded-md bg-surface-card border border-border-subtle text-text-secondary font-medium">
                Target: <strong className="text-text-primary">{summaryStats.nextTargetLabel}</strong>
              </span>
            </div>
          </div>
        </div>
      ) : (
        /* 3B. List View */
        <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle/50 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse font-body-sm text-xs">
              <thead>
                <tr className="bg-canvas-lavender/70 text-text-muted uppercase font-label-sm border-b border-border-subtle">
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Item</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Assignee</th>
                  <th className="py-3 px-4">Start</th>
                  <th className="py-3 px-4">Target / Due Date</th>
                  <th className="py-3 px-4 text-right">Progress</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/40">
                {groups.flatMap((group) =>
                  group.items.map((item) => {
                    const geo = calculateItemGeometry(
                      item,
                      group.kind,
                      timelineWindow.windowStart,
                      timelineWindow.windowEnd
                    );
                    const assignee = getItemAssignee(item, group.kind);
                    const code = getItemCode(item, group.kind);
                    return (
                      <tr
                        key={`${group.kind}-row-${item.id}`}
                        onClick={() => handleItemClick(item, group.kind)}
                        className="hover:bg-canvas-lavender/35 transition-colors cursor-pointer"
                      >
                        <td className="py-3 px-4 capitalize font-semibold text-text-secondary">
                          {group.kind}
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[11px] text-primary font-semibold">{code}</span>
                            <span className="font-semibold text-text-primary">{item.title}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-semibold capitalize ${
                              geo.isDone
                                ? 'bg-status-resolved/15 text-status-resolved'
                                : geo.isOverdue
                                ? 'bg-severity-blocker/15 text-severity-blocker'
                                : 'bg-primary-fixed text-primary'
                            }`}
                          >
                            {String(item.status || 'planned').replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-text-secondary">
                          {assignee?.full_name || 'Unassigned'}
                        </td>
                        <td className="py-3 px-4 text-text-muted">
                          {geo.startDate ? formatFullDate(geo.startDate) : '—'}
                        </td>
                        <td className="py-3 px-4">
                          {geo.hasTargetDate ? (
                            <span className={geo.isOverdue ? 'text-severity-blocker font-semibold' : 'text-text-primary'}>
                              {formatFullDate(geo.endDate)}
                            </span>
                          ) : (
                            <span className="text-text-muted italic">No due date</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-semibold text-text-primary">
                          {geo.progressPct}%
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Task Detail Drawer */}
      <TaskDetailDrawer
        isOpen={Boolean(selectedTask)}
        onClose={() => setSelectedTask(null)}
        task={selectedTask}
        project={project}
        onUpdateTask={async (taskId, patch) => {
          const updated = await taskService.update(taskId, patch);
          await fetchTimeline({ silent: true });
          onProjectUpdated?.();
          return updated;
        }}
        onDeleteTask={async (taskId) => {
          await taskService.delete(taskId);
          setSelectedTask(null);
          await fetchTimeline({ silent: true });
          onProjectUpdated?.();
        }}
      />

      {/* Choose Create Type Modal (Milestone vs Task) */}
      <Modal
        isOpen={isCreateChoiceOpen}
        onClose={() => setIsCreateChoiceOpen(false)}
        title="Add to Project Timeline"
        size="sm"
      >
        <div className="grid grid-cols-1 gap-3">
          <button
            type="button"
            onClick={() => {
              setIsCreateChoiceOpen(false);
              setIsCreateTaskOpen(true);
            }}
            className="p-4 rounded-xl border border-border-subtle bg-canvas-main hover:bg-canvas-lavender/60 text-left flex items-center gap-3 cursor-pointer transition-colors"
          >
            <div className="w-10 h-10 rounded-lg bg-primary-fixed text-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined">checklist</span>
            </div>
            <div>
              <p className="font-headline-sm text-sm font-bold text-text-primary">Create Task</p>
              <p className="text-xs text-text-secondary">Add an engineering task with optional due date and assignee.</p>
            </div>
          </button>

          <button
            type="button"
            onClick={openCreateMilestoneModal}
            className="p-4 rounded-xl border border-border-subtle bg-canvas-main hover:bg-canvas-lavender/60 text-left flex items-center gap-3 cursor-pointer transition-colors"
          >
            <div className="w-10 h-10 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined">diamond</span>
            </div>
            <div>
              <p className="font-headline-sm text-sm font-bold text-text-primary">Create Milestone</p>
              <p className="text-xs text-text-secondary">Add a target delivery checkpoint or release milestone.</p>
            </div>
          </button>
        </div>
      </Modal>

      {/* Create Task Modal */}
      <CreateTaskModal
        isOpen={isCreateTaskOpen}
        onClose={() => setIsCreateTaskOpen(false)}
        project={project}
        defaultProjectId={projectId}
        defaultStatus={TASK_STATUS.TODO}
        lockProject={true}
        onCreateTask={async (payload) => {
          const created = await taskService.create({
            ...payload,
            project_id: projectId,
          });
          window.dispatchEvent(new CustomEvent('task-created', { detail: created }));
          await fetchTimeline({ silent: true });
          onProjectUpdated?.();
          return created;
        }}
      />

      {/* Create Milestone Modal */}
      <Modal
        isOpen={isCreateMilestoneOpen}
        onClose={() => setIsCreateMilestoneOpen(false)}
        title="Create Project Milestone"
        size="sm"
      >
        <form onSubmit={handleCreateMilestoneSubmit} className="space-y-4">
          {msError && (
            <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {msError}
            </div>
          )}
          <div>
            <label className="block text-xs font-semibold text-text-secondary mb-1">Milestone Title *</label>
            <input
              type="text"
              required
              value={msTitle}
              onChange={(e) => setMsTitle(e.target.value)}
              placeholder="e.g. OIDC Gateway QA Signoff"
              className="w-full h-9 px-3 rounded-lg bg-canvas-main border border-border-subtle text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-text-secondary mb-1">Description</label>
            <textarea
              rows={2}
              value={msDescription}
              onChange={(e) => setMsDescription(e.target.value)}
              placeholder="Optional scope or acceptance criteria"
              className="w-full p-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-text-secondary mb-1">Target Date</label>
              <input
                type="date"
                value={msDueDate}
                onChange={(e) => setMsDueDate(e.target.value)}
                className="w-full h-9 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-secondary mb-1">Status</label>
              <select
                value={msStatus}
                onChange={(e) => setMsStatus(e.target.value)}
                className="w-full h-9 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary focus:outline-none"
              >
                <option value="planned">Planned</option>
                <option value="on_track">On Track</option>
                <option value="at_risk">At Risk</option>
                <option value="completed">Completed</option>
              </select>
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-text-secondary mb-1">
              Progress ({msProgress}%)
            </label>
            <input
              type="range"
              min={0}
              max={100}
              value={msProgress}
              onChange={(e) => setMsProgress(Number(e.target.value))}
              className="w-full accent-primary"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-border-subtle">
            <button
              type="button"
              onClick={() => setIsCreateMilestoneOpen(false)}
              className="px-4 py-2 rounded-lg border border-border-subtle text-xs font-semibold text-text-secondary hover:bg-canvas-lavender cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={msSaving}
              className="px-4 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              {msSaving ? 'Saving...' : 'Create Milestone'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Milestone Detail Modal */}
      <Modal
        isOpen={Boolean(selectedMilestone)}
        onClose={() => setSelectedMilestone(null)}
        title={selectedMilestone?.title || 'Milestone Details'}
        size="sm"
      >
        {selectedMilestone && (
          <form onSubmit={handleUpdateMilestoneSubmit} className="space-y-4">
            {msError && (
              <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                {msError}
              </div>
            )}
            <p className="text-xs text-text-secondary">
              {selectedMilestone.description || 'No description provided for this milestone.'}
            </p>
            <div className="p-3 rounded-lg bg-canvas-main border border-border-subtle space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-text-muted">Owner</span>
                <span className="font-semibold text-text-primary">
                  {selectedMilestone.owner?.full_name || 'Unassigned'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-text-muted">Target Date</span>
                <span className="font-semibold text-text-primary">
                  {selectedMilestone.due_date ? formatFullDate(selectedMilestone.due_date) : 'No target date'}
                </span>
              </div>
            </div>

            {canWrite ? (
              <>
                <div>
                  <label className="block text-xs font-semibold text-text-secondary mb-1">Status</label>
                  <select
                    value={msStatus}
                    onChange={(e) => setMsStatus(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-xs text-text-primary"
                  >
                    <option value="planned">Planned</option>
                    <option value="on_track">On Track</option>
                    <option value="at_risk">At Risk</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-text-secondary mb-1">
                    Completion ({msProgress}%)
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={msProgress}
                    onChange={(e) => setMsProgress(Number(e.target.value))}
                    className="w-full accent-primary"
                  />
                </div>
              </>
            ) : (
              <div className="flex justify-between text-xs">
                <span className="text-text-muted">Progress</span>
                <span className="font-bold text-text-primary">{selectedMilestone.progress_pct}%</span>
              </div>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
              <Link
                to={`/workspace/projects/${projectId}/overview`}
                className="text-xs font-semibold text-primary hover:underline"
              >
                View in Project Overview
              </Link>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedMilestone(null)}
                  className="px-3 py-1.5 rounded-lg border border-border-subtle text-xs font-semibold text-text-secondary cursor-pointer"
                >
                  Close
                </button>
                {canWrite && (
                  <button
                    type="submit"
                    disabled={msSaving}
                    className="px-4 py-1.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                  >
                    {msSaving ? 'Updating...' : 'Save Changes'}
                  </button>
                )}
              </div>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};

export default ProjectTimelineTab;
