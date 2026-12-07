import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useOutletContext } from 'react-router-dom';
import projectsService from '../../services/projectsService';
import { taskService } from '../tasks/services/taskService';
import CreateTaskModal from '../tasks/components/CreateTaskModal';
import TaskDetailDrawer from '../tasks/components/TaskDetailDrawer';
import { TASK_STATUS, TASK_PRIORITY_LABEL } from '../tasks/constants/taskEnums';
import Avatar from '../../components/common/Avatar';

/**
 * Screen 41: Project Kanban Board
 * Visual Reference: Stitch Screen 41 (`9c73b43a9dcb41dc891f0cad0310e666`)
 * Route: `/workspace/projects/:id/board`
 */
export const ProjectKanbanTab = () => {
  const { id } = useParams();
  const context = useOutletContext();
  const project = context?.project;
  const onProjectUpdated = context?.onProjectUpdated;
  const taskSyncVersion = context?.taskSyncVersion || 0;
  const projectId = project?.id || id;

  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [draggedTaskId, setDraggedTaskId] = useState(null);

  // Shared CreateTaskModal state
  const [showCreateTask, setShowCreateTask] = useState(false);
  const [newTaskColumn, setNewTaskColumn] = useState(TASK_STATUS.TODO);

  // Shared TaskDetailDrawer state
  const [selectedTask, setSelectedTask] = useState(null);
  const isDraggingRef = useRef(false);
  const drawerTriggerRef = useRef(null);

  // Filter states
  const [search, setSearch] = useState('');
  const [selectedAssignee, setSelectedAssignee] = useState('all');

  const hasMountedSyncRef = useRef(false);

  const columns = [
    { key: TASK_STATUS.TODO, label: 'To Do', color: 'border-text-muted', badgeBg: 'bg-surface-container' },
    { key: TASK_STATUS.IN_PROGRESS, label: 'In Progress', color: 'border-btn-primary', badgeBg: 'bg-primary-fixed' },
    { key: TASK_STATUS.IN_REVIEW, label: 'In Review', color: 'border-severity-major', badgeBg: 'bg-severity-major/15' },
    { key: TASK_STATUS.DONE, label: 'Done', color: 'border-status-resolved', badgeBg: 'bg-status-resolved/15' },
  ];

  const fetchTasks = useCallback(async ({ silent = false } = {}) => {
    if (!projectId) return;
    try {
      if (!silent) setLoading(true);
      setError(null);
      const data = await projectsService.getTasks(projectId);
      const nextTasks = Array.isArray(data) ? data : [];
      setTasks(nextTasks);
      setSelectedTask((prev) => {
        if (!prev) return null;
        return nextTasks.find((t) => t.id === prev.id) || prev;
      });
    } catch (err) {
      setError(err.message || 'Failed to fetch tasks');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    hasMountedSyncRef.current = false;
    fetchTasks();
  }, [fetchTasks]);

  useEffect(() => {
    if (!hasMountedSyncRef.current) {
      hasMountedSyncRef.current = true;
      return;
    }
    fetchTasks({ silent: true });
  }, [taskSyncVersion, fetchTasks]);

  // Drag and Drop handlers
  const handleDragStart = (e, taskId) => {
    isDraggingRef.current = true;
    e.dataTransfer.setData('text/plain', taskId);
    setDraggedTaskId(taskId);
  };

  const handleDragEnd = () => {
    setDraggedTaskId(null);
    setTimeout(() => {
      isDraggingRef.current = false;
    }, 0);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
  };

  const handleDrop = async (e, targetStatus) => {
    e.preventDefault();
    const taskId = e.dataTransfer.getData('text/plain') || draggedTaskId;
    if (!taskId) return;

    // Optimistic UI update
    setTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, status: targetStatus } : t))
    );
    setDraggedTaskId(null);

    try {
      const updated = await taskService.changeStatus(taskId, targetStatus);
      setTasks((prev) => prev.map((t) => (t.id === taskId ? updated : t)));
      window.dispatchEvent(
        new CustomEvent('task-updated', { detail: updated })
      );
      onProjectUpdated?.();
    } catch (err) {
      console.error('Failed to update task status:', err);
      // Rollback on failure
      fetchTasks({ silent: true });
    }
  };

  const handleOpenTaskDetails = (task, triggerEl) => {
    if (isDraggingRef.current) return;
    drawerTriggerRef.current = triggerEl || document.activeElement;
    setSelectedTask(task);
  };

  const filteredTasks = tasks.filter((t) => {
    const q = search.toLowerCase();
    const matchesSearch =
      !search ||
      (t.title || '').toLowerCase().includes(q) ||
      (t.task_number || '').toLowerCase().includes(q);
    const matchesAssignee =
      selectedAssignee === 'all' ||
      (t.assignee_id || t.assigned_to_id) === selectedAssignee;
    return matchesSearch && matchesAssignee;
  });

  return (
    <div className="flex flex-col gap-space-md">
      {/* Kanban Board Action Toolbar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-space-md bg-surface-card rounded-xl p-space-md shadow-sm border border-border-subtle/50">
        <div className="flex items-center gap-space-md flex-1">
          {/* Search Bar */}
          <div className="relative flex-1 max-w-xs">
            <span className="material-symbols-outlined absolute left-3 top-2.5 text-text-muted text-[18px]">search</span>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter tasks..."
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-canvas-main border border-border-subtle font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          {/* Assignee Filter */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSelectedAssignee('all')}
              className={`px-3 py-1.5 rounded-lg font-label-sm text-label-sm transition-colors ${
                selectedAssignee === 'all' ? 'bg-primary text-white' : 'bg-canvas-main text-text-secondary hover:text-text-primary'
              }`}
            >
              All Assignees
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setNewTaskColumn(TASK_STATUS.TODO);
            setShowCreateTask(true);
          }}
          className="h-10 sm:h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
        >
          <span className="material-symbols-outlined text-[16px]">add</span>
          <span>New Task</span>
        </button>
      </div>

      {error && !loading && (
        <div role="alert" className="p-3 rounded-xl bg-error-container/40 text-error font-body-sm flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => fetchTasks()}
            className="px-2.5 py-1 rounded-lg bg-error-container text-error font-label-sm text-label-sm cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center p-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          <span className="ml-3 font-body-md text-text-secondary">Loading tasks...</span>
        </div>
      ) : (
        /* Kanban Columns Container: Smooth Horizontal Scroll on mobile/tablet, 4-col Grid on Desktop */
        <div className="flex overflow-x-auto pb-4 gap-space-md xl:grid xl:grid-cols-4 xl:overflow-x-visible items-start">
          {columns.map((col) => {
            const colTasks = filteredTasks.filter((t) => {
              const s = (t.status || TASK_STATUS.TODO).toLowerCase().replace('to_do', 'todo');
              return s === col.key;
            });

            return (
              <div
                key={col.key}
                onDragOver={handleDragOver}
                onDrop={(e) => handleDrop(e, col.key)}
                className="w-[280px] sm:w-[320px] shrink-0 xl:w-auto xl:shrink bg-canvas-main/80 rounded-xl p-space-md flex flex-col gap-space-sm min-h-[600px] border border-border-subtle/50 transition-colors hover:bg-canvas-lavender/30"
              >
                {/* Column Header */}
                <div className="flex items-center justify-between pb-space-xs border-b border-border-subtle/60">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${
                        col.key === TASK_STATUS.DONE
                          ? 'bg-status-resolved'
                          : col.key === TASK_STATUS.IN_PROGRESS
                          ? 'bg-btn-primary'
                          : col.key === TASK_STATUS.IN_REVIEW
                          ? 'bg-severity-major'
                          : 'bg-text-muted'
                      }`}
                    />
                    <h2 className="font-headline-sm text-[15px] font-bold text-text-primary">{col.label}</h2>
                    <span className="px-2 py-0.5 rounded-full bg-surface-card text-text-secondary font-label-sm text-label-sm font-semibold shadow-xs">
                      {colTasks.length}
                    </span>
                  </div>

                  <button
                    type="button"
                    aria-label={`Add task to ${col.label}`}
                    onClick={() => {
                      setNewTaskColumn(col.key);
                      setShowCreateTask(true);
                    }}
                    className="w-7 h-7 rounded-lg hover:bg-surface-card text-text-muted hover:text-text-primary flex items-center justify-center transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[18px]">add</span>
                  </button>
                </div>

                {/* Task Cards Stack */}
                <div className="flex flex-col gap-space-sm pt-space-xs">
                  {colTasks.length === 0 ? (
                    <div className="py-8 text-center border-2 border-dashed border-border-subtle/80 rounded-xl">
                      <span className="font-body-sm text-[12px] text-text-muted">No tasks in {col.label}</span>
                    </div>
                  ) : (
                    colTasks.map((t) => {
                      const priorityKey = (t.priority || 'medium').toLowerCase();
                      const isUrgent = priorityKey === 'urgent' || priorityKey === 'blocker';
                      const isHigh = priorityKey === 'high';
                      const priorityLabel = (TASK_PRIORITY_LABEL[priorityKey] || priorityKey).toUpperCase();

                      return (
                        <article
                          key={t.id}
                          role="button"
                          tabIndex={0}
                          aria-label={`Open task ${t.task_number || ''}: ${t.title}`}
                          draggable
                          onDragStart={(e) => handleDragStart(e, t.id)}
                          onDragEnd={handleDragEnd}
                          onClick={(e) => handleOpenTaskDetails(t, e.currentTarget)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              if (e.target !== e.currentTarget) return;
                              e.preventDefault();
                              handleOpenTaskDetails(t, e.currentTarget);
                            }
                          }}
                          className={`group bg-surface-card p-space-md rounded-xl shadow-sm hover:shadow-md transition-all cursor-pointer active:cursor-grabbing flex flex-col gap-space-sm border border-border-subtle/40 hover:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
                            draggedTaskId === t.id ? 'opacity-60' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-label-sm text-label-sm text-text-muted tracking-wide font-mono">
                              {t.task_number}
                            </span>
                            {/* Priority Badge */}
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-label-sm text-label-sm font-semibold ${
                                isUrgent
                                  ? 'bg-severity-blocker/15 text-severity-blocker'
                                  : isHigh
                                  ? 'bg-severity-major/15 text-severity-major'
                                  : 'bg-surface-container text-text-secondary'
                              }`}
                            >
                              <span className="material-symbols-outlined text-[14px]">
                                {isUrgent ? 'priority_high' : isHigh ? 'arrow_upward' : 'remove'}
                              </span>
                              {priorityLabel}
                            </span>
                          </div>

                          <h3 className="font-headline-sm text-[14px] text-text-primary group-hover:text-primary transition-colors leading-snug font-semibold">
                            {t.title}
                          </h3>

                          {t.description && (
                            <p className="font-body-sm text-body-sm text-text-secondary line-clamp-2">
                              {t.description}
                            </p>
                          )}

                          <div className="pt-space-xs flex items-center justify-between mt-auto border-t border-border-subtle/30">
                            <div className="flex items-center gap-space-sm text-text-muted font-label-sm text-label-sm">
                              {t.due_date ? (
                                <span className="flex items-center gap-1 text-text-secondary">
                                  <span className="material-symbols-outlined text-[15px]">schedule</span>
                                  {new Date(t.due_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                                </span>
                              ) : (
                                <span className="flex items-center gap-1 text-text-muted">
                                  <span className="material-symbols-outlined text-[15px]">schedule</span>
                                  No due date
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1">
                              {t.assignee && (
                                <Avatar
                                  src={t.assignee.avatar_url}
                                  name={t.assignee.display_name || t.assignee.full_name}
                                  size="xs"
                                />
                              )}
                            </div>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Shared Context-Aware Create Task Modal */}
      <CreateTaskModal
        isOpen={showCreateTask}
        onClose={() => setShowCreateTask(false)}
        project={project}
        defaultProjectId={projectId}
        defaultStatus={newTaskColumn}
        lockProject={true}
        onCreateTask={async (payload) => {
          const created = await taskService.create({
            ...payload,
            project_id: projectId,
          });
          window.dispatchEvent(new CustomEvent('task-created', { detail: created }));
          await fetchTasks({ silent: true });
          onProjectUpdated?.();
          return created;
        }}
      />

      {/* Shared Task Details Drawer */}
      <TaskDetailDrawer
        isOpen={Boolean(selectedTask)}
        onClose={() => setSelectedTask(null)}
        task={selectedTask}
        project={project}
        triggerRef={drawerTriggerRef}
        onUpdateTask={async (taskId, updates) => {
          const updated = await taskService.update(taskId, updates);
          setTasks((prev) => prev.map((t) => (t.id === taskId ? updated : t)));
          setSelectedTask(updated);
          window.dispatchEvent(new CustomEvent('task-updated', { detail: updated }));
          onProjectUpdated?.();
          return updated;
        }}
        onDeleteTask={async (taskId) => {
          await taskService.delete(taskId);
          setTasks((prev) => prev.filter((t) => t.id !== taskId));
          setSelectedTask(null);
          window.dispatchEvent(
            new CustomEvent('task-deleted', { detail: { id: taskId, project_id: projectId } })
          );
          onProjectUpdated?.();
        }}
      />
    </div>
  );
};

export default ProjectKanbanTab;
