/**
 * taskService — API calls for the tasks module.
 * All methods return raw API data or null/[] on error.
 */
import {
  apiClient,
  buildWebSocketUrl,
  notifyWorkspaceAccessRevoked,
  refreshAuthSessionForWebSocket,
  safeCloseWebSocket,
} from '../../../services/api';
import {
  isWsWorkspaceRevocationClose,
  shouldAttemptWsAuthRefresh,
} from '../../../utils/authCookieHelpers';

const BASE = '/tasks';

export const taskService = {
  list: async (params = {}) => {
    try {
      const res = await apiClient.get(BASE, { params });
      return res.data;
    } catch {
      return { items: [], total: 0, page: 1, page_size: 25 };
    }
  },

  listMy: async (params = {}) => {
    try {
      const res = await apiClient.get(`${BASE}/my`, { params });
      return res.data;
    } catch {
      return { items: [], total: 0, page: 1, page_size: 25 };
    }
  },

  get: async (taskId) => {
    try {
      const res = await apiClient.get(`${BASE}/${taskId}`);
      return res.data;
    } catch {
      return null;
    }
  },

  create: async (payload) => {
    const res = await apiClient.post(BASE, payload);
    return res.data;
  },

  update: async (taskId, payload) => {
    const res = await apiClient.patch(`${BASE}/${taskId}`, payload);
    return res.data;
  },

  changeStatus: async (taskId, newStatus) => {
    const res = await apiClient.patch(`${BASE}/${taskId}/status`, { status: newStatus });
    return res.data;
  },

  delete: async (taskId) => {
    await apiClient.delete(`${BASE}/${taskId}`);
  },

  listComments: async (taskId) => {
    try {
      const res = await apiClient.get(`${BASE}/${taskId}/comments`);
      return res.data;
    } catch {
      return [];
    }
  },

  addComment: async (taskId, body) => {
    const res = await apiClient.post(`${BASE}/${taskId}/comments`, { body });
    return res.data;
  },

  listAttachments: async (taskId) => {
    try {
      const res = await apiClient.get(`${BASE}/${taskId}/attachments`);
      return res.data;
    } catch {
      return [];
    }
  },

  registerAttachment: async (taskId, metadata) => {
    const res = await apiClient.post(`${BASE}/${taskId}/attachments`, metadata);
    return res.data;
  },

  deleteAttachment: async (taskId, attachmentId) => {
    await apiClient.delete(`${BASE}/${taskId}/attachments/${attachmentId}`);
  },

  getActivity: async (taskId, page = 1, pageSize = 20) => {
    try {
      const res = await apiClient.get(`${BASE}/${taskId}/activity`, {
        params: { page, page_size: pageSize },
      });
      return res.data;
    } catch {
      return { items: [], total: 0, page, page_size: pageSize };
    }
  },

  listLinkedTickets: async (taskId) => {
    try {
      const res = await apiClient.get(`${BASE}/${taskId}/tickets`);
      if (res.data?.items) return res.data.items;
      if (Array.isArray(res.data)) return res.data;
      const fallback = await apiClient.get('/tickets', { params: { task_id: taskId } });
      return Array.isArray(fallback.data) ? fallback.data : fallback.data?.items || [];
    } catch {
      return [];
    }
  },

  linkTicket: async (taskId, ticketId) => {
    const res = await apiClient.post(`${BASE}/${taskId}/tickets/${ticketId}`);
    return res.data;
  },

  unlinkTicket: async (taskId, ticketId) => {
    const res = await apiClient.delete(`${BASE}/${taskId}/tickets/${ticketId}`);
    return res.data;
  },

  getEnums: async () => {
    try {
      const res = await apiClient.get(`${BASE}/meta/enums`);
      return res.data;
    } catch {
      return null;
    }
  },
};

export const connectTasksWebSocket = (onMessage, workspaceId) => {
  const endpoint = workspaceId ? `/api/v1/tasks/ws/${encodeURIComponent(workspaceId)}` : '/api/v1/tasks/ws';
  const wsUrl = buildWebSocketUrl(endpoint);

  let isDisposed = false;
  let currentWs = null;
  let reconnectTimer = null;
  let authRefreshAttempted = false;

  const clearTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const handleRevoked = () => {
    controller.close(1000, 'Workspace access revoked');
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('workspace-access-revoked', handleRevoked);
  }

  const connect = () => {
    if (isDisposed) return;
    clearTimer();
    if (currentWs) {
      const prevWs = currentWs;
      currentWs = null;
      safeCloseWebSocket(prevWs);
    }

    try {
      const socket = new WebSocket(wsUrl);
      currentWs = socket;
      socket._dispose = () => {};

      socket.onopen = () => {
        if (isDisposed || currentWs !== socket) {
          safeCloseWebSocket(socket);
          return;
        }
        authRefreshAttempted = false;
      };

      socket.onmessage = (event) => {
        if (isDisposed || currentWs !== socket) return;
        try {
          const parsed = JSON.parse(event.data);
          if (parsed?.event === 'workspace_access_revoked') {
            isDisposed = true;
            clearTimer();
            safeCloseWebSocket(socket);
            notifyWorkspaceAccessRevoked({
              code: parsed?.data?.code || 'membership_suspended',
              message: 'Your workspace access has been suspended or revoked.',
            });
            return;
          }
          onMessage?.(parsed);
        } catch {}
      };

      socket.onerror = (err) => {
        if (isDisposed || currentWs !== socket) return;
        if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
        console.warn('Tasks WebSocket error:', err);
      };

      socket.onclose = (event) => {
        if (isDisposed || currentWs !== socket) return;
        if (shouldAttemptWsAuthRefresh(event, authRefreshAttempted)) {
          authRefreshAttempted = true;
          refreshAuthSessionForWebSocket().then((ok) => {
            if (!isDisposed && ok) {
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                connect();
              }, 250);
            } else {
              controller._dispose();
            }
          });
          return;
        }
        if (event?.code === 1008) {
          controller._dispose();
          if (isWsWorkspaceRevocationClose(event)) {
            notifyWorkspaceAccessRevoked({
              code: event.reason,
              message: 'Your workspace access has been suspended or revoked.',
            });
          }
        }
      };
    } catch (err) {
      console.warn('Tasks WebSocket initialization failed:', err);
    }
  };

  const controller = {
    _isWsController: true,
    get readyState() {
      return currentWs ? currentWs.readyState : WebSocket.CLOSED;
    },
    close(code = 1000, reason = 'Normal component unmount') {
      controller._dispose();
      if (currentWs) {
        const closingWs = currentWs;
        currentWs = null;
        if (closingWs.readyState === WebSocket.OPEN) {
          try {
            closingWs.close(code, reason);
          } catch (_) {}
        } else {
          safeCloseWebSocket(closingWs);
        }
      }
    },
    addEventListener(type, listener, options) {
      currentWs?.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      currentWs?.removeEventListener(type, listener, options);
    },
    _dispose() {
      isDisposed = true;
      clearTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', handleRevoked);
      }
    },
  };

  connect();
  return controller;
};
