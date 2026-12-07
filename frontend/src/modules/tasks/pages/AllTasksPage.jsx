import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import useTasks from '../hooks/useTasks';
import TaskRow from '../components/TaskRow';
import TaskDetailDrawer from '../components/TaskDetailDrawer';
import CreateTaskModal from '../components/CreateTaskModal';
import { EmptyState, ErrorState } from '../../design-system';
import { resolveCollectionViewState, COLLECTION_STATES } from '../../../utils/emptyStateResolver';
import { useToast } from '../../../context/ToastContext';
import { useAuth } from '../../../context/AuthContext';
import {
  TASK_STATUS_OPTIONS,
  TASK_STATUS_LABEL,
  TASK_PRIORITY_OPTIONS,
  TASK_PRIORITY_LABEL,
  TASK_TYPE_OPTIONS,
  TASK_TYPE_LABEL,
} from '../constants/taskEnums';

/**
 * AllTasksPage (Prompt 30)
 * Central workspace task repository with filtering, search, pagination,
 * creation modal, and contextual task detail drawer.
 */
export const AllTasksPage = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlStatus = searchParams.get('status') || '';
  const urlPriority = searchParams.get('priority') || '';
  const urlSearch = searchParams.get('search') || '';
  const [drawerTab, setDrawerTab] = useState('discussion');

  const { user: currentUser } = useAuth();
  const toast = useToast();
  const canCreateTask = (currentUser?.role || '').toLowerCase() !== 'viewer';

  const {
    tasks,
    total,
    loading,
    error,
    filters,
    selectedTask,
    setSelectedTask,
    fetchTasks,
    createTask,
    updateTask,
    changeStatus,
    deleteTask,
    updateFilter,
    resetFilters,
  } = useTasks({
    initialFilters: {
      status: urlStatus,
      priority: urlPriority,
      search: urlSearch,
    },
  });

  // Sync state when URL params change
  useEffect(() => {
    const st = searchParams.get('status') || '';
    if (st !== (filters.status || '')) {
      updateFilter('status', st);
    }
  }, [searchParams]);

  // Sync task_id from URL if linking directly to a task
  useEffect(() => {
    const urlTaskId = searchParams.get('task_id');
    if (urlTaskId && tasks.length > 0) {
      const found = tasks.find((t) => t.id === urlTaskId);
      if (found) {
        setSelectedTask(found);
      }
    }
  }, [searchParams, tasks]);

  const handleStatusFilterChange = (val) => {
    updateFilter('status', val);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (!val) {
        next.delete('status');
      } else {
        next.set('status', val);
      }
      return next;
    }, { replace: true });
  };

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);

  const hasActiveFilters = Boolean(
    filters.status || filters.priority || filters.task_type || filters.search
  );

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="font-headline-lg text-headline-lg text-text-primary">All Tasks</h1>
            <span className="px-2.5 py-0.5 rounded-full bg-primary-fixed text-primary font-bold font-mono text-label-sm">
              {total}
            </span>
          </div>
          <p className="font-body-sm text-body-sm text-text-secondary mt-1">
            Track, filter, and prioritize operational engineering deliverables
          </p>
        </div>

        {/* Action Button (Permission-Gated) */}
        {canCreateTask && (
          <button
            type="button"
            onClick={() => setIsCreateModalOpen(true)}
            className="h-10 px-4 rounded-xl bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center justify-center gap-2 shadow-[0_2px_8px_rgba(104,72,232,0.25)] transition-all active:scale-95"
          >
            <span className="material-symbols-outlined text-[18px]">add</span>
            <span>Create Task</span>
          </button>
        )}
      </div>

      {/* Filter and Search Bar */}
      <div className="bg-surface-card p-4 rounded-2xl border border-border-subtle shadow-xs space-y-3">
        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-3">
          {/* Search Input */}
          <div className="relative flex-1">
            <span className="material-symbols-outlined absolute left-3 top-2.5 text-text-muted text-[18px]">
              search
            </span>
            <input
              type="text"
              value={filters.search || ''}
              onChange={(e) => updateFilter('search', e.target.value)}
              placeholder="Search by title or TASK-#..."
              className="w-full h-10 pl-9 pr-4 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-body-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          {/* Filter Dropdowns */}
          <div className="flex items-center gap-2 flex-wrap">
            {/* Status Filter */}
            <select
              value={filters.status || ''}
              onChange={(e) => handleStatusFilterChange(e.target.value)}
              className="h-10 px-3 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-label-md text-label-md focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="">All Statuses</option>
              {TASK_STATUS_OPTIONS.map((st) => (
                <option key={st} value={st}>
                  {TASK_STATUS_LABEL[st]}
                </option>
              ))}
            </select>

            {/* Priority Filter */}
            <select
              value={filters.priority || ''}
              onChange={(e) => updateFilter('priority', e.target.value)}
              className="h-10 px-3 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-label-md text-label-md focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="">All Priorities</option>
              {TASK_PRIORITY_OPTIONS.map((pr) => (
                <option key={pr} value={pr}>
                  {TASK_PRIORITY_LABEL[pr]}
                </option>
              ))}
            </select>

            {/* Type Filter */}
            <select
              value={filters.task_type || ''}
              onChange={(e) => updateFilter('task_type', e.target.value)}
              className="h-10 px-3 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-label-md text-label-md focus:outline-none focus:ring-2 focus:ring-primary/20 hidden sm:inline-block"
            >
              <option value="">All Types</option>
              {TASK_TYPE_OPTIONS.map((tp) => (
                <option key={tp} value={tp}>
                  {TASK_TYPE_LABEL[tp]}
                </option>
              ))}
            </select>

            {/* Reset Filters Button */}
            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="h-10 px-3 rounded-xl border border-border-subtle hover:bg-canvas-lavender text-text-secondary hover:text-text-primary font-label-md text-label-md flex items-center gap-1 transition-colors"
                title="Clear all filters"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
                <span>Clear</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Task List / Table Card */}
      <div className="bg-surface-card rounded-2xl border border-border-subtle shadow-xs overflow-hidden">
        {/* Table Header */}
        <div className="flex items-center justify-between px-4 py-3 bg-canvas-main border-b border-border-subtle text-text-muted font-label-sm text-label-sm uppercase tracking-wider">
          <div className="flex items-center gap-3">
            <span>Work Item</span>
          </div>
          <div className="flex items-center gap-8">
            <span className="hidden sm:inline">Priority</span>
            <span>Status</span>
          </div>
        </div>

        {/* Loading State */}
        {loading && (
          <div className="flex flex-col items-center justify-center py-24 gap-3 text-text-muted">
            <span className="material-symbols-outlined text-[36px] animate-spin text-primary">
              refresh
            </span>
            <p className="font-body-sm text-body-sm">Loading workspace tasks...</p>
          </div>
        )}

        {/* Error State (Never show Empty State when request failed) */}
        {!loading && error && (
          <div className="p-6">
            <ErrorState
              variant="500"
              title="Unable to Load Tasks"
              description={error?.response?.data?.detail || error?.message || 'Failed to fetch tasks.'}
              onRetry={() => fetchTasks?.()}
            />
          </div>
        )}

        {/* Empty State */}
        {(() => {
          const taskViewState = resolveCollectionViewState({
            loading,
            error,
            items: tasks,
            searchQuery: filters.search,
            hasActiveFilters: Boolean(filters.status || filters.priority || filters.task_type),
          });
          if (
            taskViewState !== COLLECTION_STATES.EMPTY_SEARCH &&
            taskViewState !== COLLECTION_STATES.EMPTY_FILTERED &&
            taskViewState !== COLLECTION_STATES.EMPTY_DATA
          ) {
            return null;
          }
          const isSearch = taskViewState === COLLECTION_STATES.EMPTY_SEARCH;
          const isFiltered = taskViewState === COLLECTION_STATES.EMPTY_FILTERED;
          return (
            <div className="p-6">
              <EmptyState
                variant={isSearch ? 'search' : isFiltered ? 'filtered' : 'default'}
                icon="task_alt"
                title={
                  isSearch
                    ? 'No matching tasks'
                    : isFiltered
                    ? 'No tasks match active filters'
                    : 'No tasks created yet'
                }
                description={
                  isSearch || isFiltered
                    ? 'Try adjusting your filters or search keywords to find what you are looking for.'
                    : 'Get started by creating your first task to track work items across your team.'
                }
                canPerformAction={canCreateTask}
                action={{
                  label: 'Create First Task',
                  onClick: () => setIsCreateModalOpen(true),
                }}
                secondaryAction={
                  isSearch || isFiltered
                    ? { label: 'Reset Filters', onClick: () => resetFilters?.() }
                    : null
                }
                className="border-0 shadow-none"
              />
            </div>
          );
        })()}

        {/* Tasks List */}
        {!loading && !error && tasks.length > 0 && (
          <div className="divide-y divide-border-subtle">
            {tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                onSelectTask={(t, tab = 'discussion') => {
                  setDrawerTab(tab);
                  setSelectedTask(t);
                }}
                onStatusChange={(taskId, newStatus) => changeStatus(taskId, newStatus)}
                onUpdateTask={(taskId, updates) => updateTask(taskId, updates)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Task Detail Drawer */}
      <TaskDetailDrawer
        isOpen={Boolean(selectedTask)}
        onClose={() => setSelectedTask(null)}
        task={selectedTask}
        initialTab={drawerTab}
        onUpdateTask={(taskId, updates) => updateTask(taskId, updates)}
        onDeleteTask={(taskId) => deleteTask(taskId)}
      />

      {/* Create Task Modal */}
      <CreateTaskModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onCreateTask={createTask}
      />
    </div>
  );
};

export default AllTasksPage;
