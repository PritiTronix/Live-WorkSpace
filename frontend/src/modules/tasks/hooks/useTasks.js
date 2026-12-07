/**
 * useTasks — Unified hook for tasks data management, filtering, and real-time updates.
 * Used by AllTasksPage, MyTasksPage, and contextual task drawers.
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { taskService, connectTasksWebSocket } from '../services/taskService';
import { safeCloseWebSocket } from '../../../services/api';

export const useTasks = ({ isMyTasks = false, initialFilters = {}, autoConnect = true } = {}) => {
  const [tasks, setTasks] = useState([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedTask, setSelectedTask] = useState(null);
  const [filters, setFilters] = useState({
    page: 1,
    page_size: 25,
    status: '',
    priority: '',
    task_type: '',
    search: '',
    ...initialFilters,
  });

  const wsRef = useRef(null);
  const refreshTimerRef = useRef(null);
  const fetchTasksRef = useRef(null);

  const fetchTasks = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const activeParams = Object.entries(filters).reduce((acc, [k, v]) => {
        if (v !== '' && v !== null && v !== undefined) acc[k] = v;
        return acc;
      }, {});

      const data = isMyTasks
        ? await taskService.listMy(activeParams)
        : await taskService.list(activeParams);

      setTasks(data.items || []);
      setTotal(data.total || 0);
      if (data.stats) {
        setStats(data.stats);
      } else if (data.todo_count !== undefined) {
        setStats({
          total: data.total || 0,
          todo: data.todo_count || 0,
          in_progress: data.in_progress_count || 0,
          done: data.done_count || 0,
        });
      }
    } catch (err) {
      setError(err);
      if (!silent) {
        setTasks([]);
        setTotal(0);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [isMyTasks, filters]);

  fetchTasksRef.current = fetchTasks;

  useEffect(() => {
    fetchTasks();
  }, [fetchTasks]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      fetchTasksRef.current?.({ silent: true });
    }, 80);
  }, []);

  // Handle WebSocket live updates using authoritative backend queries (prevents double-counting)
  const handleWsMessage = useCallback((payload) => {
    if (!payload?.event) return;

    switch (payload.event) {
      case 'task_created':
        scheduleRefresh();
        break;
      case 'task_updated': {
        const updatedTask = payload.task;
        const targetId = updatedTask?.id || payload.task_id;
        if (targetId) {
          setSelectedTask((prev) => {
            if (!prev || prev.id !== targetId) return prev;
            if (updatedTask) return updatedTask;
            if (payload.changes) return { ...prev, ...payload.changes };
            return prev;
          });
        }
        scheduleRefresh();
        break;
      }
      case 'task_status_changed':
        if (payload.task_id && payload.status) {
          setSelectedTask((prev) =>
            prev && prev.id === payload.task_id ? { ...prev, status: payload.status } : prev
          );
        }
        scheduleRefresh();
        break;
      case 'task_deleted':
        if (payload.task_id) {
          setSelectedTask((prev) => (prev && prev.id === payload.task_id ? null : prev));
        }
        scheduleRefresh();
        break;
      case 'comment_added':
        if (payload.task_id) {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === payload.task_id
                ? { ...t, comment_count: (t.comment_count || 0) + 1 }
                : t
            )
          );
          setSelectedTask((prev) =>
            prev && prev.id === payload.task_id
              ? { ...prev, comment_count: (prev.comment_count || 0) + 1 }
              : prev
          );
        }
        break;
      default:
        break;
    }
  }, [scheduleRefresh]);

  useEffect(() => {
    const handleLocalTaskMutation = () => {
      scheduleRefresh();
    };
    window.addEventListener('task-created', handleLocalTaskMutation);
    window.addEventListener('task-updated', handleLocalTaskMutation);
    window.addEventListener('task-deleted', handleLocalTaskMutation);

    if (autoConnect) {
      wsRef.current = connectTasksWebSocket(handleWsMessage);
    }

    return () => {
      window.removeEventListener('task-created', handleLocalTaskMutation);
      window.removeEventListener('task-updated', handleLocalTaskMutation);
      window.removeEventListener('task-deleted', handleLocalTaskMutation);
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      if (wsRef.current) {
        safeCloseWebSocket(wsRef.current);
        wsRef.current = null;
      }
    };
  }, [autoConnect, handleWsMessage, scheduleRefresh]);

  const createTask = async (payload) => {
    const newTask = await taskService.create(payload);
    window.dispatchEvent(new CustomEvent('task-created', { detail: newTask }));
    await fetchTasks({ silent: true });
    return newTask;
  };

  const updateTask = async (taskId, updates) => {
    const updated = await taskService.update(taskId, updates);
    if (selectedTask && selectedTask.id === taskId) {
      setSelectedTask(updated);
    }
    window.dispatchEvent(new CustomEvent('task-updated', { detail: updated }));
    await fetchTasks({ silent: true });
    return updated;
  };

  const changeStatus = async (taskId, newStatus) => {
    const updated = await taskService.changeStatus(taskId, newStatus);
    if (selectedTask && selectedTask.id === taskId) {
      setSelectedTask(updated);
    }
    window.dispatchEvent(new CustomEvent('task-updated', { detail: updated }));
    await fetchTasks({ silent: true });
    return updated;
  };

  const deleteTask = async (taskId) => {
    await taskService.delete(taskId);
    if (selectedTask && selectedTask.id === taskId) {
      setSelectedTask(null);
    }
    window.dispatchEvent(new CustomEvent('task-deleted', { detail: { id: taskId } }));
    await fetchTasks({ silent: true });
  };

  const updateFilter = (key, value) => {
    setFilters((prev) => ({
      ...prev,
      [key]: value,
      page: 1, // reset page on filter change
    }));
  };

  const resetFilters = () => {
    setFilters({
      page: 1,
      page_size: 25,
      status: '',
      priority: '',
      task_type: '',
      search: '',
    });
  };

  return {
    tasks,
    total,
    stats,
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
  };
};

export default useTasks;
