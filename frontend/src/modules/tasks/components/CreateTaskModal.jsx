import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import Modal from '../../design-system/components/Modal';
import Avatar from '../../../components/common/Avatar';
import { projectsService } from '../../../services/projectsService';
import { authService, getApiErrorMessage } from '../../../services/api';
import {
  TASK_STATUS,
  TASK_STATUS_LABEL,
  TASK_PRIORITY_OPTIONS,
  TASK_PRIORITY_LABEL,
  TASK_TYPE_OPTIONS,
  TASK_TYPE_LABEL,
  TASK_PRIORITY,
  TASK_TYPE,
} from '../constants/taskEnums';

const ORG_TASK_VALUE = '__org__';

const INITIAL_STATUS_OPTIONS = [
  TASK_STATUS.TODO,
  TASK_STATUS.IN_PROGRESS,
  TASK_STATUS.IN_REVIEW,
  TASK_STATUS.DONE,
];

const normalizeInitialStatus = (rawStatus) => {
  const normalized = String(rawStatus || TASK_STATUS.TODO)
    .toLowerCase()
    .trim()
    .replace('to_do', 'todo');
  return INITIAL_STATUS_OPTIONS.includes(normalized) ? normalized : TASK_STATUS.TODO;
};

/**
 * CreateTaskModal
 * Shared, context-aware modal for creating tasks across Dashboard, Tasks pages, and Project views:
 * - Global / Dashboard context: selectable Project (including Organization Task option), Initial Status defaults to To Do
 * - Project context (lockProject): read-only locked Project context using the project's actual ID
 * - Board column '+' trigger: pre-selects Initial Status from the column (todo, in_progress, in_review, done)
 * - Read-only 'Created by' showing the authenticated user (creator is derived server-side)
 * - Project-scoped Assignee selector that clears incompatible assignees when the project changes
 */
export const CreateTaskModal = ({
  isOpen,
  onClose,
  onCreateTask,
  defaultProjectId = '',
  defaultStatus = TASK_STATUS.TODO,
  lockProject = false,
  project = null,
}) => {
  const normalizedDefaultStatus = useMemo(
    () => normalizeInitialStatus(defaultStatus),
    [defaultStatus]
  );

  const lockedProjectId = lockProject ? (project?.id || defaultProjectId || '') : '';

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState(normalizedDefaultStatus);
  const [priority, setPriority] = useState('');
  const [taskType, setTaskType] = useState('');
  const [storyPoints, setStoryPoints] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const [projectId, setProjectId] = useState(lockedProjectId || defaultProjectId || '');
  const [projects, setProjects] = useState([]);
  const [isLoadingProjects, setIsLoadingProjects] = useState(false);
  const [projectsError, setProjectsError] = useState(null);

  const [projectMembers, setProjectMembers] = useState([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const [membersError, setMembersError] = useState(null);
  const [currentUser, setCurrentUser] = useState(() => authService.getCurrentUserSync());
  const [assigneeId, setAssigneeId] = useState('');

  const [isAssigneeOpen, setIsAssigneeOpen] = useState(false);
  const [assigneeSearch, setAssigneeSearch] = useState('');

  const assigneeRef = useRef(null);
  const latestProjectReqRef = useRef('');
  const isSubmittingRef = useRef(false);

  const effectiveLockedProject = useMemo(() => {
    if (!lockProject) return null;
    if (project && (project.id || project.name)) return project;
    return projects.find((p) => p.id === lockedProjectId || p.key === lockedProjectId) || null;
  }, [lockProject, project, projects, lockedProjectId]);

  const resolvedProjectId = lockProject
    ? (effectiveLockedProject?.id || lockedProjectId || projectId)
    : projectId;

  const hasSelectedRealProject = Boolean(
    resolvedProjectId && resolvedProjectId !== ORG_TASK_VALUE
  );

  const fetchProjects = useCallback(async () => {
    setIsLoadingProjects(true);
    setProjectsError(null);
    try {
      const data = await projectsService.getProjects();
      const list = Array.isArray(data) ? data : (data?.projects || data?.items || []);
      const safeList = list || [];
      setProjects(safeList);
      return safeList;
    } catch (err) {
      console.error('Failed to load projects:', err);
      setProjectsError('Failed to load projects.');
      return [];
    } finally {
      setIsLoadingProjects(false);
    }
  }, []);

  const fetchProjectMembers = useCallback(async (targetProjId) => {
    if (!targetProjId || targetProjId === ORG_TASK_VALUE) {
      latestProjectReqRef.current = '';
      setProjectMembers([]);
      setMembersError(null);
      setIsLoadingMembers(false);
      return;
    }

    latestProjectReqRef.current = targetProjId;
    setIsLoadingMembers(true);
    setMembersError(null);
    try {
      const data = await projectsService.getProjectMembers(targetProjId);
      if (latestProjectReqRef.current !== targetProjId) return;

      const rawMembers = Array.isArray(data) ? data : (data?.members || []);
      const uniqueMap = new Map();
      for (const m of rawMembers) {
        const u = m?.user || m;
        if (
          u &&
          u.id &&
          u.is_active !== false &&
          u.account_state !== 'inactive' &&
          u.status !== 'suspended' &&
          !uniqueMap.has(u.id)
        ) {
          uniqueMap.set(u.id, {
            ...u,
            project_role: m?.role || u.role,
          });
        }
      }
      const nextMembers = Array.from(uniqueMap.values());
      setProjectMembers(nextMembers);
      setAssigneeId((prev) => (prev && !nextMembers.some((m) => m.id === prev) ? '' : prev));
    } catch (err) {
      if (latestProjectReqRef.current !== targetProjId) return;
      console.error('Failed to load project members:', err);
      setProjectMembers([]);
      setMembersError('Failed to load project members. Please try again.');
    } finally {
      if (latestProjectReqRef.current === targetProjId) {
        setIsLoadingMembers(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    isSubmittingRef.current = false;
    setTitle('');
    setDescription('');
    setStatus(normalizedDefaultStatus);
    setPriority('');
    setTaskType('');
    setStoryPoints('');
    setDueDate('');
    setErrorMessage('');
    setIsSubmitting(false);

    const initialProj = lockProject
      ? (project?.id || defaultProjectId || '')
      : (defaultProjectId || '');
    setProjectId(initialProj);
    setAssigneeId('');
    setIsAssigneeOpen(false);
    setAssigneeSearch('');
    setProjectMembers([]);
    setMembersError(null);
    setProjectsError(null);

    const user = authService.getCurrentUserSync();
    if (user && user.id) {
      setCurrentUser(user);
    }
    authService.getCurrentUser().then((u) => {
      if (u && u.id) setCurrentUser(u);
    }).catch(() => {});

    if (lockProject && project?.id) {
      fetchProjectMembers(project.id);
    } else {
      fetchProjects().then((loadedProjects) => {
        if (!initialProj || initialProj === ORG_TASK_VALUE) return;
        const matched = loadedProjects.find(
          (p) => p.id === initialProj || p.key === initialProj
        );
        const resolvedId = matched ? matched.id : initialProj;
        setProjectId(resolvedId);
        fetchProjectMembers(resolvedId);
      });
    }
  }, [
    isOpen,
    lockProject,
    project,
    defaultProjectId,
    normalizedDefaultStatus,
    fetchProjects,
    fetchProjectMembers,
  ]);

  const handleProjectChange = (newProjId) => {
    if (lockProject) return;
    setProjectId(newProjId);
    setAssigneeId('');
    setAssigneeSearch('');
    setIsAssigneeOpen(false);
    fetchProjectMembers(newProjId);
  };

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (assigneeRef.current && !assigneeRef.current.contains(e.target)) {
        setIsAssigneeOpen(false);
      }
    };
    if (isAssigneeOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isAssigneeOpen]);

  const filteredAssignees = useMemo(() => {
    if (!assigneeSearch.trim()) return projectMembers;
    const q = assigneeSearch.toLowerCase().trim();
    return projectMembers.filter((u) => {
      const name = (u.full_name || u.display_name || '').toLowerCase();
      const email = (u.email || '').toLowerCase();
      const role = (u.project_role || u.role || u.title || '').toLowerCase();
      return name.includes(q) || email.includes(q) || role.includes(q);
    });
  }, [projectMembers, assigneeSearch]);

  const selectedAssignee = projectMembers.find((u) => u.id === assigneeId) || null;
  const creatorName = currentUser?.display_name || currentUser?.full_name || currentUser?.email || 'Current User';
  const creatorRole = currentUser?.title || currentUser?.role || '';

  const lockedProjectDisplay = useMemo(() => {
    if (!lockProject) return '';
    if (effectiveLockedProject?.name) {
      return effectiveLockedProject.key
        ? `${effectiveLockedProject.name} (${effectiveLockedProject.key})`
        : effectiveLockedProject.name;
    }
    if (isLoadingProjects) return 'Loading project...';
    return resolvedProjectId || 'Current Project';
  }, [lockProject, effectiveLockedProject, isLoadingProjects, resolvedProjectId]);

  const hasUnsavedChanges = Boolean(
    title.trim() ||
    description.trim() ||
    status !== normalizedDefaultStatus ||
    priority ||
    taskType ||
    storyPoints !== '' ||
    dueDate ||
    (!lockProject && projectId && projectId !== (defaultProjectId || '')) ||
    assigneeId
  );

  const handleSubmit = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (isSubmittingRef.current) return;
    setErrorMessage('');

    if (!title.trim()) {
      setErrorMessage('Task title is required.');
      return;
    }
    if (!resolvedProjectId) {
      setErrorMessage('Project selection is required.');
      return;
    }
    if (storyPoints !== '') {
      const parsedPoints = Number(storyPoints);
      if (!Number.isInteger(parsedPoints) || parsedPoints < 0) {
        setErrorMessage('Story points must be a whole number of 0 or greater.');
        return;
      }
    }

    try {
      isSubmittingRef.current = true;
      setIsSubmitting(true);

      const effectiveProjectId = lockProject
        ? (effectiveLockedProject?.id || lockedProjectId)
        : (resolvedProjectId === ORG_TASK_VALUE ? null : resolvedProjectId);

      const isValidAssignee = Boolean(
        effectiveProjectId &&
        assigneeId &&
        projectMembers.some((m) => m.id === assigneeId)
      );
      const effectiveAssigneeId = isValidAssignee ? assigneeId : null;

      const payload = {
        title: title.trim(),
        description: description.trim() || null,
        status: status || TASK_STATUS.TODO,
        priority: priority || TASK_PRIORITY.MEDIUM,
        task_type: taskType || TASK_TYPE.FEATURE,
        story_points: storyPoints !== '' ? Number(storyPoints) : null,
        due_date: dueDate ? new Date(dueDate).toISOString() : null,
        project_id: effectiveProjectId,
        assignee_id: effectiveAssigneeId,
        assigned_to_id: effectiveAssigneeId,
      };

      await onCreateTask(payload);
      onClose();
    } catch (err) {
      console.error('Failed to create task', err);
      setErrorMessage(getApiErrorMessage(err, 'Failed to create task.'));
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const footer = (
    <div className="flex items-center justify-end gap-3 w-full">
      <button
        type="button"
        onClick={onClose}
        disabled={isSubmitting}
        className="px-4 py-2.5 rounded-xl border border-border-subtle text-text-secondary hover:bg-canvas-lavender font-label-md text-label-md transition-colors disabled:opacity-50"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={handleSubmit}
        disabled={isSubmitting}
        className="px-5 py-2.5 rounded-xl bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md shadow-sm transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
      >
        {isSubmitting ? (
          <>
            <span className="material-symbols-outlined text-[16px] animate-spin">refresh</span>
            <span>Creating...</span>
          </>
        ) : (
          <>
            <span className="material-symbols-outlined text-[16px]">add</span>
            <span>Create Task</span>
          </>
        )}
      </button>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Create Task"
      subtitle="Add an operational or feature work item"
      size="lg"
      footer={footer}
      closeOnBackdrop={!isSubmitting}
      closeOnEscape={!isSubmitting}
      hasUnsavedChanges={hasUnsavedChanges}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {errorMessage && (
          <div role="alert" className="p-3 rounded-xl bg-error-container/40 text-error font-body-sm flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">error</span>
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Title */}
        <div>
          <label htmlFor="create-task-title" className="block font-label-md text-label-md text-text-secondary mb-1">
            Title <span className="text-error">*</span>
          </label>
          <input
            id="create-task-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Prepare Q3 release checklist"
            aria-required="true"
            required
            className="w-full h-11 px-3.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-body-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
            autoFocus
          />
        </div>

        {/* Project & Initial Status */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Project */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="create-task-project" className="block font-label-md text-label-md text-text-secondary">
                Project <span className="text-error">*</span>
              </label>
              {lockProject ? (
                <span className="text-[11px] text-text-muted flex items-center gap-0.5">
                  <span className="material-symbols-outlined text-[13px]">lock</span>
                  Read-only
                </span>
              ) : (
                isLoadingProjects && (
                  <span className="text-[11px] text-text-muted flex items-center gap-1">
                    <span className="material-symbols-outlined text-[13px] animate-spin">refresh</span>
                    Loading...
                  </span>
                )
              )}
            </div>

            {lockProject ? (
              <div
                id="create-task-project"
                role="textbox"
                aria-readonly="true"
                aria-label="Project"
                className="w-full h-11 px-3 rounded-lg border border-border-subtle bg-canvas-main/70 flex items-center justify-between opacity-90"
              >
                <div className="flex items-center gap-2 min-w-0 pr-2">
                  <span className="material-symbols-outlined text-primary text-[18px] shrink-0">
                    {effectiveLockedProject?.icon || 'folder'}
                  </span>
                  <span className="font-label-md text-label-md text-text-primary truncate">
                    {lockedProjectDisplay}
                  </span>
                </div>
                <span className="material-symbols-outlined text-text-muted text-[16px] shrink-0">lock</span>
              </div>
            ) : (
              <>
                <select
                  id="create-task-project"
                  value={projectId}
                  onChange={(e) => handleProjectChange(e.target.value)}
                  aria-required="true"
                  required
                  className="w-full h-11 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm focus:outline-none focus:ring-2 focus:ring-primary/20 cursor-pointer"
                >
                  <option value="">Select project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.key})
                    </option>
                  ))}
                  <option value={ORG_TASK_VALUE}>No Project (Organization Task)</option>
                </select>
                {projectsError && (
                  <p className="text-xs text-error mt-1">{projectsError}</p>
                )}
              </>
            )}
          </div>

          {/* Initial Status */}
          <div>
            <label htmlFor="create-task-status" className="block font-label-md text-label-md text-text-secondary mb-1">
              Initial Status
            </label>
            <select
              id="create-task-status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full h-11 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm focus:outline-none focus:ring-2 focus:ring-primary/20 cursor-pointer"
            >
              {INITIAL_STATUS_OPTIONS.map((st) => (
                <option key={st} value={st}>
                  {TASK_STATUS_LABEL[st]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Type & Priority */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="create-task-type" className="block font-label-md text-label-md text-text-secondary mb-1">
              Type
            </label>
            <select
              id="create-task-type"
              value={taskType}
              onChange={(e) => setTaskType(e.target.value)}
              className="w-full h-10 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="">Select type</option>
              {TASK_TYPE_OPTIONS.map((tp) => (
                <option key={tp} value={tp}>
                  {TASK_TYPE_LABEL[tp]}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="create-task-priority" className="block font-label-md text-label-md text-text-secondary mb-1">
              Priority
            </label>
            <select
              id="create-task-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              className="w-full h-10 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
            >
              <option value="">Select priority</option>
              {TASK_PRIORITY_OPTIONS.map((pr) => (
                <option key={pr} value={pr}>
                  {TASK_PRIORITY_LABEL[pr]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Story Points & Due Date */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="create-task-story-points" className="block font-label-md text-label-md text-text-secondary mb-1">
              Story Points
            </label>
            <input
              id="create-task-story-points"
              type="number"
              min="0"
              step="1"
              value={storyPoints}
              onChange={(e) => setStoryPoints(e.target.value)}
              placeholder="Optional (0 or more)"
              className="w-full h-10 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div>
            <label htmlFor="create-task-due-date" className="block font-label-md text-label-md text-text-secondary mb-1">
              Due Date
            </label>
            <input
              id="create-task-due-date"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full h-10 px-3 rounded-lg border border-border-subtle bg-canvas-main text-text-primary font-body-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
        </div>

        {/* Created by & Assignee Fields */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Created by (read-only) */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <span id="create-task-created-by-label" className="block font-label-md text-label-md text-text-secondary">
                Created by
              </span>
              <span className="text-[11px] text-text-muted flex items-center gap-0.5">
                <span className="material-symbols-outlined text-[13px]">lock</span>
                Read-only
              </span>
            </div>

            <div
              role="textbox"
              aria-labelledby="create-task-created-by-label"
              aria-readonly="true"
              className="w-full h-11 px-3 rounded-lg border border-border-subtle bg-canvas-main/70 flex items-center justify-between opacity-90"
            >
              <div className="flex items-center gap-2 min-w-0 pr-2">
                <Avatar
                  src={currentUser?.avatar_url}
                  name={creatorName}
                  size="sm"
                  shape="rounded-full"
                />
                <div className="flex flex-col min-w-0">
                  <span className="font-label-md text-label-md text-text-primary truncate">
                    {creatorName}
                  </span>
                  {creatorRole && (
                    <span className="text-[10px] text-text-muted capitalize leading-none">
                      {creatorRole}
                    </span>
                  )}
                </div>
              </div>
              <span className="material-symbols-outlined text-text-muted text-[16px]">lock</span>
            </div>
          </div>

          {/* Assignee */}
          <div className="relative" ref={assigneeRef}>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="create-task-assignee-btn" className="block font-label-md text-label-md text-text-secondary">
                Assignee
              </label>
              {isLoadingMembers && (
                <span className="text-[11px] text-text-muted flex items-center gap-1">
                  <span className="material-symbols-outlined text-[13px] animate-spin">refresh</span>
                  Loading...
                </span>
              )}
            </div>

            <button
              id="create-task-assignee-btn"
              type="button"
              disabled={!hasSelectedRealProject || isLoadingMembers}
              aria-haspopup="listbox"
              aria-expanded={isAssigneeOpen}
              onClick={() => {
                if (!hasSelectedRealProject) return;
                setIsAssigneeOpen((prev) => !prev);
              }}
              className={`w-full h-11 px-3 rounded-lg border border-border-subtle flex items-center justify-between transition-colors text-left focus:outline-none focus:ring-2 focus:ring-primary/20 ${
                !hasSelectedRealProject
                  ? 'bg-canvas-main/50 text-text-muted cursor-not-allowed opacity-65'
                  : 'bg-canvas-main hover:bg-canvas-lavender/30 cursor-pointer'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0 pr-2">
                {selectedAssignee ? (
                  <>
                    <Avatar
                      src={selectedAssignee.avatar_url}
                      name={selectedAssignee.display_name || selectedAssignee.full_name}
                      size="sm"
                      shape="rounded-full"
                    />
                    <div className="flex flex-col min-w-0">
                      <span className="font-label-md text-label-md text-text-primary truncate">
                        {selectedAssignee.display_name || selectedAssignee.full_name}
                      </span>
                      {(selectedAssignee.title || selectedAssignee.project_role || selectedAssignee.role) && (
                        <span className="text-[10px] text-text-muted capitalize leading-none">
                          {selectedAssignee.title || selectedAssignee.project_role || selectedAssignee.role}
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex items-center gap-2 text-text-muted">
                    <span className="w-7 h-7 rounded-full bg-border-subtle/50 flex items-center justify-center text-text-muted">
                      <span className="material-symbols-outlined text-[16px]">person</span>
                    </span>
                    <span className="font-body-sm text-body-sm text-text-muted">
                      {!resolvedProjectId
                        ? 'Select a project first'
                        : resolvedProjectId === ORG_TASK_VALUE
                        ? 'Project required to assign'
                        : 'Unassigned'}
                    </span>
                  </div>
                )}
              </div>
              <span className="material-symbols-outlined text-text-muted text-[18px]">
                {isAssigneeOpen ? 'expand_less' : 'expand_more'}
              </span>
            </button>

            {/* Assignee Dropdown Popover */}
            {isAssigneeOpen && hasSelectedRealProject && (
              <div
                role="listbox"
                aria-label="Project members"
                className="absolute left-0 right-0 top-full mt-1.5 z-40 bg-surface-card rounded-xl shadow-xl border border-border-subtle overflow-hidden animate-in fade-in zoom-in-95 duration-100"
              >
                <div className="p-2 border-b border-border-subtle bg-canvas-main">
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-surface-card rounded-lg border border-border-subtle">
                    <span className="material-symbols-outlined text-text-muted text-[16px]">search</span>
                    <input
                      type="text"
                      value={assigneeSearch}
                      onChange={(e) => setAssigneeSearch(e.target.value)}
                      placeholder="Search project member..."
                      aria-label="Search project member"
                      autoFocus
                      className="w-full bg-transparent border-0 outline-none font-body-sm text-body-sm text-text-primary placeholder:text-text-muted"
                    />
                    {assigneeSearch && (
                      <button
                        type="button"
                        onClick={() => setAssigneeSearch('')}
                        aria-label="Clear member search"
                        className="text-text-muted hover:text-text-primary"
                      >
                        <span className="material-symbols-outlined text-[14px]">close</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="max-h-52 overflow-y-auto p-1 divide-y divide-border-subtle/30">
                  {isLoadingMembers && (
                    <div className="p-4 text-center text-text-muted font-body-sm flex items-center justify-center gap-2">
                      <span className="material-symbols-outlined text-[18px] animate-spin">refresh</span>
                      <span>Loading project members...</span>
                    </div>
                  )}

                  {!isLoadingMembers && membersError && (
                    <div className="p-3 text-center text-error font-body-sm space-y-2">
                      <p className="text-xs">{membersError}</p>
                      <button
                        type="button"
                        onClick={() => fetchProjectMembers(resolvedProjectId)}
                        className="px-2.5 py-1 text-xs rounded-lg bg-error-container/40 text-error hover:bg-error-container font-semibold transition-colors"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {!isLoadingMembers && !membersError && (
                    <div
                      role="option"
                      aria-selected={!assigneeId}
                      onClick={() => {
                        setAssigneeId('');
                        setIsAssigneeOpen(false);
                        setAssigneeSearch('');
                      }}
                      className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${
                        !assigneeId
                          ? 'bg-canvas-lavender text-primary font-semibold'
                          : 'hover:bg-canvas-lavender/50 text-text-primary'
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="w-7 h-7 rounded-full bg-border-subtle/40 flex items-center justify-center text-text-muted">
                          <span className="material-symbols-outlined text-[16px]">person_off</span>
                        </span>
                        <div className="flex flex-col text-left">
                          <span className="font-label-md text-label-md">Unassigned</span>
                          <span className="text-[10px] text-text-muted">Leave task without an owner</span>
                        </div>
                      </div>
                      {!assigneeId && (
                        <span className="material-symbols-outlined text-primary text-[18px]">check</span>
                      )}
                    </div>
                  )}

                  {!isLoadingMembers && !membersError && filteredAssignees.length === 0 && (
                    <div className="p-4 text-center text-text-muted font-body-sm">
                      <span className="material-symbols-outlined text-[20px] text-text-muted block mb-1">
                        person_search
                      </span>
                      <span>
                        {projectMembers.length === 0
                          ? 'No members in this project'
                          : 'No matching project members found'}
                      </span>
                    </div>
                  )}

                  {!isLoadingMembers &&
                    !membersError &&
                    filteredAssignees.map((u) => {
                      const isSelected = u.id === assigneeId;
                      const displayName = u.display_name || u.full_name || u.email;
                      const roleTag = u.title || u.project_role || u.role || 'Member';
                      return (
                        <div
                          key={u.id}
                          role="option"
                          aria-selected={isSelected}
                          onClick={() => {
                            setAssigneeId(u.id);
                            setIsAssigneeOpen(false);
                            setAssigneeSearch('');
                          }}
                          className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-canvas-lavender text-primary font-semibold'
                              : 'hover:bg-canvas-lavender/50 text-text-primary'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0 pr-2">
                            <Avatar
                              src={u.avatar_url}
                              name={displayName}
                              size="sm"
                              shape="rounded-full"
                            />
                            <div className="flex flex-col text-left min-w-0">
                              <span className="font-label-md text-label-md truncate">
                                {displayName}
                              </span>
                              <span className="text-[11px] text-text-muted truncate">
                                {roleTag} • {u.email}
                              </span>
                            </div>
                          </div>
                          {isSelected && (
                            <span className="material-symbols-outlined text-primary text-[18px]">check</span>
                          )}
                        </div>
                      );
                    })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Description */}
        <div>
          <label htmlFor="create-task-description" className="block font-label-md text-label-md text-text-secondary mb-1">
            Description
          </label>
          <textarea
            id="create-task-description"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Add details, prerequisites, or implementation plan..."
            className="w-full p-3 rounded-xl border border-border-subtle bg-canvas-main text-text-primary font-body-sm placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/20 resize-none"
          />
        </div>
      </form>
    </Modal>
  );
};

export default CreateTaskModal;
