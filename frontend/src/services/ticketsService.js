import {
  apiClient,
  authService,
  buildWebSocketUrl,
  notifyWorkspaceAccessRevoked,
  refreshAuthSessionForWebSocket,
  safeCloseWebSocket,
  resolveApiUrl,
} from './api';
import {
  isWsWorkspaceRevocationClose,
  shouldAttemptWsAuthRefresh,
} from '../utils/authCookieHelpers';

/**
 * Tickets API Service
 * Handles tickets, stats, board, priority views, comments, and attachments
 */
export const ticketsService = {
  getStats: async (params = {}) => {
    const res = await apiClient.get('/tickets/stats', { params });
    return res.data;
  },

  getTickets: async (params = {}) => {
    const res = await apiClient.get('/tickets', { params });
    return res.data;
  },

  getPendingAcknowledgments: async (config = {}) => {
    const res = await apiClient.get('/tickets/pending-acknowledgments', config);
    return res.data;
  },

  getBoard: async (params = {}) => {
    const res = await apiClient.get('/tickets/board', { params });
    return res.data;
  },

  getPriority: async (params = {}) => {
    const res = await apiClient.get('/tickets/priority', { params });
    return res.data;
  },

  getCritical: async (params = {}) => {
    const res = await apiClient.get('/tickets/critical', { params });
    return res.data;
  },

  getTicket: async (ticketId) => {
    const res = await apiClient.get(`/tickets/${ticketId}`);
    return res.data;
  },

  getSlaConfig: async () => {
    const res = await apiClient.get('/settings/sla');
    return res.data;
  },

  getSlaPolicies: async () => {
    const res = await apiClient.get('/sla/policies');
    return res.data;
  },

  createTicket: async (ticketData) => {
    const res = await apiClient.post('/tickets', ticketData);
    return res.data;
  },

  updateTicket: async (ticketId, updateData) => {
    const res = await apiClient.patch(`/tickets/${ticketId}`, updateData);
    return res.data;
  },

  deleteTicket: async (ticketId) => {
    const res = await apiClient.delete(`/tickets/${ticketId}`);
    return res.data;
  },

  addComment: async (ticketId, commentData) => {
    const res = await apiClient.post(`/tickets/${ticketId}/comments`, commentData);
    return res.data;
  },

  getAttachments: async (ticketId) => {
    const res = await apiClient.get(`/tickets/${ticketId}/attachments`);
    return res.data;
  },

  getHandoffs: async (ticketId) => {
    const res = await apiClient.get(`/tickets/${ticketId}/handoffs`);
    return res.data;
  },

  addAttachment: async (ticketId, fileOrFormData, onUploadProgress) => {
    let payload = fileOrFormData;
    let headers = {};
    if (fileOrFormData instanceof File) {
      const formData = new FormData();
      formData.append('file', fileOrFormData);
      payload = formData;
      headers = { 'Content-Type': 'multipart/form-data' };
    } else if (fileOrFormData instanceof FormData) {
      payload = fileOrFormData;
      headers = { 'Content-Type': 'multipart/form-data' };
    }
    const res = await apiClient.post(`/tickets/${ticketId}/attachments`, payload, {
      headers,
      onUploadProgress,
    });
    return res.data;
  },

  getAttachmentPreviewBlob: async (ticketId, attachmentId) => {
    const res = await apiClient.get(`/tickets/${ticketId}/attachments/${attachmentId}/preview`, {
      responseType: 'blob',
    });
    return res.data;
  },

  downloadAttachment: async (ticketId, attachmentId, fileName = 'attachment') => {
    const res = await apiClient.get(`/tickets/${ticketId}/attachments/${attachmentId}/download`, {
      responseType: 'blob',
    });
    const blob = new Blob([res.data], { type: res.headers?.['content-type'] || 'application/octet-stream' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', fileName);
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    return true;
  },

  deleteAttachment: async (ticketId, attachmentId) => {
    const res = await apiClient.delete(`/tickets/${ticketId}/attachments/${attachmentId}`);
    return res.data;
  },

  changeStatus: async (ticketId, data) => {
    const res = await apiClient.patch(`/tickets/${ticketId}/status`, data);
    return res.data;
  },

  changeSeverity: async (ticketId, data) => {
    const res = await apiClient.patch(`/tickets/${ticketId}/severity`, data);
    return res.data;
  },

  reassignTicket: async (ticketId, data) => {
    const res = await apiClient.patch(`/tickets/${ticketId}/assignee`, data);
    return res.data;
  },

  changeDeadline: async (ticketId, data) => {
    const res = await apiClient.patch(`/tickets/${ticketId}/deadline`, data);
    return res.data;
  },

  reopenTicket: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/reopen`, data);
    return res.data;
  },

  closeTicket: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/close`, data);
    return res.data;
  },

  acceptTicket: async (ticketId, data = {}) => {
    const res = await apiClient.post(`/tickets/${ticketId}/accept`, data);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mandatory-ack-revalidate', { detail: { ticketId, action: 'accepted' } }));
    }
    return res.data;
  },

  declineTicket: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/decline`, data);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mandatory-ack-revalidate', { detail: { ticketId, action: 'declined' } }));
    }
    return res.data;
  },

  passTicket: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/pass`, data);
    return res.data;
  },

  holdTicket: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/hold`, data);
    return res.data;
  },

  resumeTicket: async (ticketId, data = {}) => {
    const res = await apiClient.post(`/tickets/${ticketId}/resume`, data);
    return res.data;
  },

  reassignTicketByOwner: async (ticketId, data) => {
    const res = await apiClient.post(`/tickets/${ticketId}/reassign`, data);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mandatory-ack-revalidate', { detail: { ticketId, action: 'reassigned' } }));
    }
    return res.data;
  },

  getAttachmentDownloadUrl: (ticketId, attachmentId) => {
    return resolveApiUrl(`/api/v1/tickets/${ticketId}/attachments/${attachmentId}/download`);
  },

  createTicketsWebSocket: (workspaceId, onEvent) => createTicketsWebSocket(workspaceId, onEvent),
};

/**
 * Helper to resolve active workspace ID strictly from authenticated context.
 * Returns null if no verified organization or workspace ID is present.
 */
export const getAuthenticatedWorkspaceId = (explicitWorkspaceId) => {
  // Authoritative tenant identity from authenticated session
  const user = authService.getCurrentUserSync();
  const authoritativeOrgId =
    user?.organization_id ||
    user?.organization?.id ||
    user?.workspace_id ||
    null;

  // Validate explicit workspace ID against authenticated tenant identity
  if (
    explicitWorkspaceId &&
    typeof explicitWorkspaceId === 'string' &&
    explicitWorkspaceId.trim() &&
    explicitWorkspaceId !== 'null' &&
    explicitWorkspaceId !== 'undefined'
  ) {
    const trimmed = explicitWorkspaceId.trim();
    if (authoritativeOrgId) {
      if (trimmed === authoritativeOrgId || (user?.organization?.slug && trimmed === user.organization.slug)) {
        return trimmed;
      }
      // Explicit ID does not match authenticated tenant; enforce verified tenant identity
      return authoritativeOrgId;
    }
    // If no authenticated tenant identity exists, disallow unverified explicit workspace IDs
    return null;
  }

  return authoritativeOrgId;
};

/**
 * Real-time WebSocket connection for ticket events scoped strictly to authenticated workspace.
 */
export const createTicketsWebSocket = (workspaceId, onEvent, onStatusChange) => {
  const user = authService.getCurrentUserSync();
  const resolvedWorkspaceId = getAuthenticatedWorkspaceId(workspaceId);

  // If user session or workspace ID is missing, transition to disconnected state without connecting
  if (!user?.id || !resolvedWorkspaceId) {
    if (typeof onStatusChange === 'function') onStatusChange(false);
    const noopCleanup = () => {};
    noopCleanup.close = noopCleanup;
    return noopCleanup;
  }

  const wsUrl = buildWebSocketUrl(`/api/v1/tickets/ws/${encodeURIComponent(resolvedWorkspaceId)}`);

  let ws = null;
  let retryTimer = null;
  let isDisposed = false;
  let authRefreshAttempted = false;

  const clearExistingTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (isDisposed) return;
    clearExistingTimer();
    retryTimer = setTimeout(() => {
      if (!isDisposed) {
        connect();
      }
    }, 3000);
  };

  const connect = () => {
    if (isDisposed) return;
    clearExistingTimer();

    // Close any prior socket instance cleanly before creating a new one
    if (ws) {
      const prevWs = ws;
      ws = null;
      safeCloseWebSocket(prevWs);
    }

    try {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (isDisposed) {
          safeCloseWebSocket(ws);
          ws = null;
          return;
        }
        authRefreshAttempted = false;
        if (typeof onStatusChange === 'function') onStatusChange(true);
      };

      ws.onmessage = (event) => {
        if (isDisposed) return;
        try {
          const payload = JSON.parse(event.data);
          if (payload?.event === 'workspace_access_revoked') {
            isDisposed = true;
            clearExistingTimer();
            if (typeof onStatusChange === 'function') onStatusChange(false);
            safeCloseWebSocket(ws);
            ws = null;
            notifyWorkspaceAccessRevoked({
              code: payload?.data?.code || 'membership_suspended',
              message: 'Your workspace access has been suspended or revoked.',
            });
            return;
          }
          if (onEvent) onEvent(payload);
        } catch (e) {
          console.error('Error parsing WS message:', e);
        }
      };

      ws.onclose = (event) => {
        if (isDisposed) return;
        if (typeof onStatusChange === 'function') onStatusChange(false);
        if (shouldAttemptWsAuthRefresh(event, authRefreshAttempted)) {
          authRefreshAttempted = true;
          refreshAuthSessionForWebSocket().then((ok) => {
            if (!isDisposed && ok) {
              scheduleReconnect();
            } else {
              isDisposed = true;
              clearExistingTimer();
            }
          });
          return;
        }
        // Do not reconnect on normal closure (1000) or authentication / policy violation (1008)
        if (event && (event.code === 1000 || event.code === 1008 || event.code === 1003)) {
          isDisposed = true;
          clearExistingTimer();
          if (isWsWorkspaceRevocationClose(event)) {
            notifyWorkspaceAccessRevoked({
              code: event.reason,
              message: 'Your workspace access has been suspended or revoked.',
            });
          }
          return;
        }
        scheduleReconnect();
      };

      ws.onerror = (err) => {
        if (isDisposed) return;
        if (typeof onStatusChange === 'function') onStatusChange(false);
        // Note: onclose will fire following onerror to handle single reconnect
      };
    } catch (err) {
      if (isDisposed) return;
      if (typeof onStatusChange === 'function') onStatusChange(false);
      scheduleReconnect();
    }
  };

  const handleRevoked = () => {
    cleanup();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('workspace-access-revoked', handleRevoked);
  }

  connect();

  function cleanup() {
    isDisposed = true;
    clearExistingTimer();
    if (typeof window !== 'undefined') {
      window.removeEventListener('workspace-access-revoked', handleRevoked);
    }
    if (typeof onStatusChange === 'function') onStatusChange(false);
    if (ws) {
      safeCloseWebSocket(ws);
      ws = null;
    }
  }

  // Provide both functional cleanup and .close() compatibility
  cleanup.close = cleanup;
  return cleanup;
};

export const connectTicketsWebSocket = createTicketsWebSocket;
ticketsService.createTicketsWebSocket = createTicketsWebSocket;
ticketsService.connectTicketsWebSocket = createTicketsWebSocket;

export default ticketsService;

