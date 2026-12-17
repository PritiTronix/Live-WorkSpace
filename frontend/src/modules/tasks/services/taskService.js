/**
 * taskService — API calls for the tasks module.
 * All methods return raw API data or null/[] on error.
 */
import {
  apiClient,
  authService,
  buildWebSocketUrl,
  notifyWorkspaceAccessRevoked,
  refreshAuthSessionForWebSocket,
} from '../../../services/api';
import { subscribeToManagedWebSocket } from '../../../utils/wsConnectionManager';

const BASE = '/tasks';
const inFlightTaskGets = new Map();

function getTaskRequestScopeKey() {
  try {
    const user = authService?.getCurrentUserSync?.();
    if (!user) return 'anon';
    const userId = user.id || 'unknown';
    const orgId = user.organization_id || user.active_organization_id || user.workspace_id || 'no-org';
    return `${userId}:${orgId}`;
  } catch {
    return 'anon';
  }
}

export function clearInFlightTaskGets() {
  inFlightTaskGets.clear();
}

if (typeof window !== 'undefined') {
  const handleTaskScopeReset = () => clearInFlightTaskGets();
  window.addEventListener('auth-session-expired', handleTaskScopeReset);
  window.addEventListener('workspace-access-revoked', handleTaskScopeReset);
  window.addEventListener('auth-user-updated', handleTaskScopeReset);
}

function coalesceTaskGet(key, fn) {
  const scopedKey = `${getTaskRequestScopeKey()}|${key}`;
  if (inFlightTaskGets.has(scopedKey)) {
    return inFlightTaskGets.get(scopedKey);
  }
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (inFlightTaskGets.get(scopedKey) === promise) {
        inFlightTaskGets.delete(scopedKey);
      }
    });
  inFlightTaskGets.set(scopedKey, promise);
  return promise;
}

function stableParamsKey(params = {}) {
  const entries = Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

export const taskService = {
  list: async (params = {}) => {
    return coalesceTaskGet(`list:${stableParamsKey(params)}`, async () => {
      try {
        const res = await apiClient.get(BASE, { params });
        return res.data;
      } catch {
        return { items: [], total: 0, page: 1, page_size: 25 };
      }
    });
  },

  listMy: async (params = {}) => {
    return coalesceTaskGet(`listMy:${stableParamsKey(params)}`, async () => {
      try {
        const res = await apiClient.get(`${BASE}/my`, { params });
        return res.data;
      } catch {
        return { items: [], total: 0, page: 1, page_size: 25 };
      }
    });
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

  uploadAttachment: async (taskId, file) => {
    const formData = new FormData();
    formData.append('file', file);
    const res = await apiClient.post(`${BASE}/${taskId}/attachments/upload`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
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
    return coalesceTaskGet(`linked:${taskId}`, async () => {
      try {
        const res = await apiClient.get(`${BASE}/${taskId}/tickets`);
        if (res.data?.items) return res.data.items;
        if (Array.isArray(res.data)) return res.data;
        const fallback = await apiClient.get('/tickets', { params: { task_id: taskId } });
        return Array.isArray(fallback.data) ? fallback.data : fallback.data?.items || [];
      } catch {
        return [];
      }
    });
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
  const currentUser = authService.getCurrentUserSync();
  const orgScope = workspaceId || currentUser?.organization_id || 'default';
  return subscribeToManagedWebSocket({
    channelKey: `tasks:${wsUrl}:${orgScope}`,
    url: wsUrl,
    isSessionActive: () => Boolean(authService.getCurrentUserSync()?.id),
    maxRetries: 5,
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitterRatio: 0.25,
    statusMap: { connected: 'open', reconnecting: 'closed', offline: 'closed' },
    returnMode: 'controller',
    onMessage,
    refreshAuth: refreshAuthSessionForWebSocket,
    onRevoked: notifyWorkspaceAccessRevoked,
  });
};
