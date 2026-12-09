import axios from 'axios';
import { resolveApiUrl } from '../utils/apiUrl';

export { resolveApiUrl };

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000/api/v1';

export const MEMBERSHIP_REVOCATION_CODES = new Set([
  'membership_suspended',
  'membership_revoked',
  'membership_pending',
  'invitation_pending',
  'organization_required',
]);

let lastRevocationDispatchAt = 0;

export const clearWorkspaceAuthCache = () => {
  inFlightMePromise = null;
  if (typeof window !== 'undefined') {
    localStorage.removeItem('user');
  }
};

export const notifyWorkspaceAccessRevoked = (payload = {}) => {
  clearWorkspaceAuthCache();
  if (typeof window === 'undefined') return;
  const now = Date.now();
  if (now - lastRevocationDispatchAt < 1000) {
    return;
  }
  lastRevocationDispatchAt = now;
  window.dispatchEvent(new CustomEvent('workspace-access-revoked', { detail: payload }));
};

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

apiClient.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('access_token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    if (
      error.response &&
      error.response.status === 401 &&
      !originalRequest._retry &&
      !originalRequest.url?.includes('/auth/login') &&
      !originalRequest.url?.includes('/auth/refresh-token')
    ) {
      originalRequest._retry = true;
      try {
        const refreshData = await authService.refreshToken();
        if (refreshData?.access_token) {
          originalRequest.headers.Authorization = `Bearer ${refreshData.access_token}`;
          return apiClient(originalRequest);
        }
      } catch (refreshError) {
        authService.logout();
        return Promise.reject(refreshError);
      }
    }

    const status = error.response?.status;
    const data = error.response?.data;
    const retryAfterHeader =
      error.response?.headers?.['retry-after'] || error.response?.headers?.['Retry-After'];
    const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) || retryAfterHeader : null;

    let errorCode = null;
    if (data?.error && typeof data.error === 'object' && data.error.code) {
      errorCode = data.error.code;
    } else if (data?.detail && typeof data.detail === 'object' && data.detail.code) {
      errorCode = data.detail.code;
    } else if (typeof data?.code === 'string') {
      errorCode = data.code;
    } else if (typeof data?.error === 'string') {
      errorCode = data.error;
    }

    let cause = 'unknown';
    if (!error.response) {
      cause = 'network';
      errorCode = errorCode || (error.code === 'ECONNABORTED' ? 'timeout' : 'network_error');
    } else if (status === 401) {
      cause = '401';
      errorCode = errorCode || 'unauthorized';
    } else if (status === 403) {
      cause = '403';
      errorCode = errorCode || 'forbidden';
    } else if (status === 404) {
      cause = '404';
      errorCode = errorCode || 'not_found';
    } else if (status === 422) {
      cause = '422';
      errorCode = errorCode || 'validation_error';
    } else if (status === 429) {
      cause = '429';
      errorCode = errorCode || 'rate_limited';
    } else if (status >= 500 && status <= 599) {
      cause = '5xx';
      errorCode = errorCode || (status === 503 ? 'service_unavailable' : 'server_error');
    }

    error.errorCode = errorCode;
    error.cause = cause;
    if (retryAfter !== null) {
      error.retryAfter = retryAfter;
    }

    if (
      status === 409 &&
      errorCode === 'TICKET_ACKNOWLEDGMENT_REQUIRED' &&
      typeof window !== 'undefined'
    ) {
      const ackTicketId =
        data?.detail?.ticket_id || data?.error?.ticket_id || null;
      window.dispatchEvent(
        new CustomEvent('mandatory-ack-revalidate', {
          detail: { code: errorCode, ticketId: ackTicketId },
        })
      );
    }

    // Clear cached workspace data and notify AuthContext + WebSockets when membership/org access is revoked
    if (status === 403 && MEMBERSHIP_REVOCATION_CODES.has(errorCode)) {
      const activeOrgs =
        data?.detail?.active_organizations ||
        data?.error?.active_organizations ||
        [];
      const message =
        data?.detail?.message ||
        data?.error?.message ||
        'Your access to this workspace is no longer active.';

      notifyWorkspaceAccessRevoked({
        code: errorCode,
        message,
        activeOrganizations: activeOrgs,
      });

      if (
        errorCode === 'organization_required' &&
        typeof window !== 'undefined' &&
        !window.location.pathname.startsWith('/onboarding') &&
        !window.location.pathname.startsWith('/auth')
      ) {
        window.location.assign('/onboarding');
      }
    }

    return Promise.reject(error);
  }
);

/**
 * Shared API Error Helper
 * Maps HTTP and network errors to consistent user-facing error messages:
 * - Network / Timeout: 'Cannot reach the server' / 'The server took too long to respond. Please retry.'
 * - 401: 'Authentication required. Please sign in.'
 * - 403: 'Access denied.' or detail message
 * - 404: 'The requested resource was not found.'
 * - 422: 'The filter is not valid'
 * - 429: 'Too many requests. Please wait a moment and try again.' (includes Retry-After when available)
 * - 5xx: 'An unexpected server error occurred. Please retry.' (503: 'Service temporarily unavailable. Please retry.')
 */
export const getApiErrorMessage = (error, defaultMessage = 'An unexpected error occurred.') => {
  if (!error) return defaultMessage;

  // Timeout error: ECONNABORTED or message contains timeout
  if (
    error.code === 'ECONNABORTED' ||
    (typeof error.message === 'string' && error.message.toLowerCase().includes('timeout'))
  ) {
    return 'The server took too long to respond. Please retry.';
  }

  // Failed connection: no response from server, network down, or connection error
  if (!error.response) {
    return 'Cannot reach the server';
  }

  const statusCode = error.response.status;

  if (statusCode === 422) {
    const detail = error.response.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    if (Array.isArray(detail) && detail[0]?.msg) return detail[0].msg;
    return 'The filter is not valid';
  }

  if (statusCode === 429) {
    const retryAfter = error.retryAfter || error.response?.headers?.['retry-after'];
    if (retryAfter) {
      return `Too many requests. Please wait ${retryAfter} second${retryAfter === 1 ? '' : 's'} and try again.`;
    }
    return 'Too many requests. Please wait a moment and try again.';
  }

  if (statusCode >= 500 && statusCode <= 599) {
    if (statusCode === 503) {
      const detail = error.response.data?.detail;
      if (error.errorCode === 'email_delivery_unavailable') {
        if (typeof detail === 'string' && detail.trim()) return detail.trim();
        if (detail && typeof detail === 'object' && detail.message) return detail.message;
        if (error.response.data?.error?.message) return error.response.data.error.message;
      }
      return 'Service temporarily unavailable. Please retry.';
    }
    return 'An unexpected server error occurred. Please retry.';
  }

  if (statusCode === 401) {
    const detail = error.response.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    return 'Authentication required. Please sign in.';
  }

  if (statusCode === 403) {
    const detail = error.response.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    if (detail && typeof detail === 'object' && detail.message) return detail.message;
    if (error.response.data?.error?.message) return error.response.data.error.message;
    return 'Access denied. You do not have permission to perform this action.';
  }

  if (statusCode === 404) {
    const detail = error.response.data?.detail;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    return 'The requested resource was not found.';
  }

  if (error.response.data?.error?.message) {
    return error.response.data.error.message;
  }

  const detail = error.response.data?.detail;
  if (typeof detail === 'string' && detail.trim()) {
    return detail.trim();
  }
  if (detail && typeof detail === 'object' && detail.message) {
    return detail.message;
  }

  return error.message || defaultMessage;
};

/**
 * Exposes full parsed error object to callers (cause, code, status, message, retryAfter).
 */
export const parseApiError = (error) => {
  if (!error) {
    return {
      cause: 'unknown',
      code: null,
      status: null,
      message: 'An unexpected error occurred.',
      retryAfter: null,
    };
  }

  const status = error.response?.status || null;
  const retryAfter =
    error.retryAfter ||
    (error.response?.headers?.['retry-after']
      ? parseInt(error.response.headers['retry-after'], 10) || error.response.headers['retry-after']
      : null);

  return {
    cause: error.cause || (!error.response ? 'network' : String(status)),
    code: error.errorCode || error.code || null,
    status,
    message: getApiErrorMessage(error),
    retryAfter,
  };
};

// Fallback user context
export const DEFAULT_USER = {
  id: '',
  full_name: '',
  email: '',
  role: 'member',
  department: '',
  presence: 'ONLINE',
  onboarding_completed: true,
  avatar_url: '',
};

// In-flight promise tracker to deduplicate concurrent /auth/me calls
let inFlightMePromise = null;

// Authentication & Profile Services
export const authService = {
  login: async (credentials) => {
    inFlightMePromise = null;
    const response = await apiClient.post('/auth/login', credentials);
    if (response.data?.access_token) {
      localStorage.setItem('access_token', response.data.access_token);
    }
    if (response.data?.refresh_token) {
      localStorage.setItem('refresh_token', response.data.refresh_token);
    }
    if (response.data?.user) {
      localStorage.setItem('user', JSON.stringify(response.data.user));
    }
    return response.data;
  },
  refreshToken: async () => {
    inFlightMePromise = null;
    const refreshToken = localStorage.getItem('refresh_token');
    if (!refreshToken) throw new Error('No refresh token available');
    const response = await axios.post(`${API_BASE_URL}/auth/refresh-token`, {
      refresh_token: refreshToken,
    });
    if (response.data?.access_token) {
      localStorage.setItem('access_token', response.data.access_token);
    }
    if (response.data?.refresh_token) {
      localStorage.setItem('refresh_token', response.data.refresh_token);
    }
    if (response.data?.user) {
      localStorage.setItem('user', JSON.stringify(response.data.user));
    }
    return response.data;
  },
  register: async (userData) => {
    const response = await apiClient.post('/auth/register', userData);
    return response.data;
  },
  forgotPassword: async (email) => {
    const response = await apiClient.post('/auth/forgot-password', { email });
    return response.data;
  },
  resetPassword: async (token, newPassword) => {
    const response = await apiClient.post('/auth/reset-password', {
      token,
      new_password: newPassword,
    });
    return response.data;
  },
  verifyEmail: async (token) => {
    const response = await apiClient.post('/auth/verify-email', { token });
    return response.data;
  },
  resendVerification: async () => {
    const response = await apiClient.post('/auth/resend-verification');
    return response.data;
  },
  getMe: async (options = {}) => {
    if (options?.force) {
      inFlightMePromise = null;
      localStorage.removeItem('user');
    }
    if (inFlightMePromise) {
      return inFlightMePromise;
    }
    inFlightMePromise = apiClient
      .get('/auth/me')
      .then((response) => {
        if (response.data) {
          localStorage.setItem('user', JSON.stringify(response.data));
        }
        return response.data;
      })
      .finally(() => {
        inFlightMePromise = null;
      });
    return inFlightMePromise;
  },
  getCurrentUserSync: () => {
    try {
      const stored = localStorage.getItem('user');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      }
      // JWT token fallback if user object is not yet saved to localStorage
      const token = localStorage.getItem('access_token');
      if (token && token.includes('.')) {
        try {
          const base64Url = token.split('.')[1];
          const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
          const payload = JSON.parse(decodeURIComponent(escape(atob(base64))));
          if (payload) {
            return {
              ...DEFAULT_USER,
              id: payload.sub || '',
              role: payload.role || 'member',
              organization_id: payload.org_id || null,
              email: payload.email || '',
            };
          }
        } catch {
          // ignore JWT decode failure
        }
      }
      return DEFAULT_USER;
    } catch {
      return DEFAULT_USER;
    }
  },
  getCurrentUser: async () => {
    try {
      let data;
      try {
        data = await authService.getMe();
      } catch {
        try {
          const response = await apiClient.get('/members/me');
          data = response.data;
        } catch {
          const response = await apiClient.get('/users/me');
          data = response.data;
        }
      }
      if (data) {
        localStorage.setItem('user', JSON.stringify(data));
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('auth-user-updated', { detail: data }));
        }
        return data;
      }
      return authService.getCurrentUserSync();
    } catch {
      return authService.getCurrentUserSync();
    }
  },
  completeOnboarding: async () => {
    const response = await apiClient.post('/auth/onboarding/complete');
    await authService.getCurrentUser();
    return response.data;
  },
  updatePresence: async (presence) => {
    try {
      const response = await apiClient.patch('/users/me/presence', { presence });
      return response.data;
    } catch {
      return { presence };
    }
  },
  logout: () => {
    inFlightMePromise = null;
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('user');
  },
  switchOrganization: async (organizationId) => {
    inFlightMePromise = null;
    const response = await apiClient.post('/auth/switch-organization', {
      organization_id: organizationId,
    });
    if (response.data?.access_token) {
      localStorage.setItem('access_token', response.data.access_token);
    }
    if (response.data?.refresh_token) {
      localStorage.setItem('refresh_token', response.data.refresh_token);
    }
    if (response.data?.user) {
      localStorage.setItem('user', JSON.stringify(response.data.user));
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('auth-user-updated', { detail: response.data.user }));
      }
    }
    return response.data;
  },
};

// Global Search Services
export const searchService = {
  search: async (query, category = 'all', options = {}) => {
    const { page = 1, limit = 20, signal } = options;
    const response = await apiClient.get('/search', {
      params: { q: query, type: category, category, page, limit },
      signal,
    });
    return response.data;
  },
  getRecentSearches: async () => {
    try {
      const response = await apiClient.get('/search/recent');
      return Array.isArray(response.data) ? response.data : [];
    } catch {
      return [];
    }
  },
  saveRecentSearch: async (query) => {
    try {
      const response = await apiClient.post('/search/recent', { query });
      return response.data;
    } catch {
      return null;
    }
  },
  clearRecentSearches: async (query) => {
    try {
      const response = await apiClient.delete('/search/recent', {
        params: query ? { query } : undefined,
      });
      return response.data;
    } catch {
      return null;
    }
  },
};

// Organization Services
export const organizationService = {
  getCurrent: async () => {
    try {
      const response = await apiClient.get('/settings/workspace');
      return response.data;
    } catch {
      return null;
    }
  },
  createOrganization: async (data) => {
    const payload = {
      name: data.name ? data.name.trim() : '',
      industry: data.industry && data.industry.trim() ? data.industry.trim() : null,
      industry_other: data.industry_other && data.industry_other.trim() ? data.industry_other.trim() : null,
      size_range: data.size_range && data.size_range.trim() ? data.size_range.trim() : null,
      logo_path: data.logo_path && data.logo_path.trim() ? data.logo_path.trim() : null,
      plan: data.plan || null,
    };
    const response = await apiClient.post('/organizations', payload);
    return response.data;
  },
  lookupJoinCode: async (code) => {
    const payload = typeof code === 'string' ? { code: code.trim().toUpperCase() } : code;
    const response = await apiClient.post('/organizations/join/lookup', payload);
    return response.data;
  },
  requestJoin: async (payloadOrCode, message) => {
    const payload =
      typeof payloadOrCode === 'string'
        ? { code: payloadOrCode.trim().toUpperCase(), ...(message ? { message: message.trim() } : {}) }
        : payloadOrCode;
    const response = await apiClient.post('/organizations/join', payload);
    return response.data;
  },
  myJoinRequests: async () => {
    const response = await apiClient.get('/organizations/join-requests/mine');
    return response.data;
  },
  cancelJoinRequest: async (requestId) => {
    const response = await apiClient.post(`/organizations/join-requests/${requestId}/cancel`);
    return response.data;
  },
  listJoinRequests: async (organizationId, status, page = 1, pageSize = 20) => {
    const params = { page, page_size: pageSize };
    if (status) {
      params.status = String(status).toLowerCase().trim();
    }
    const response = await apiClient.get(`/organizations/${organizationId}/join-requests`, { params });
    return response.data;
  },
  approveJoinRequest: async (organizationId, requestId) => {
    const response = await apiClient.post(
      `/organizations/${organizationId}/join-requests/${requestId}/approve`
    );
    return response.data;
  },
  rejectJoinRequest: async (organizationId, requestId, reason) => {
    let payload = {};
    if (typeof reason === 'string') {
      if (reason.trim()) payload = { decision_reason: reason.trim() };
    } else if (reason && typeof reason === 'object') {
      payload = reason;
    }
    const response = await apiClient.post(
      `/organizations/${organizationId}/join-requests/${requestId}/reject`,
      payload
    );
    return response.data;
  },
  generateJoinCode: async (organizationId, options = {}) => {
    const response = await apiClient.post(`/organizations/${organizationId}/join-code`, options);
    return response.data;
  },
  revokeJoinCode: async (organizationId) => {
    const response = await apiClient.delete(`/organizations/${organizationId}/join-code`);
    return response.data;
  },
};

// Dashboard Services
const ensurePlainObject = (data, endpoint) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid response payload from ${endpoint}`);
  }
  return data;
};

const ensureArray = (data, endpoint) => {
  if (!Array.isArray(data)) {
    throw new Error(`Invalid array response payload from ${endpoint}`);
  }
  return data;
};

export const dashboardService = {
  getFilters: async (config = {}) => {
    const response = await apiClient.get('/dashboard/filters', config);
    return ensurePlainObject(response.data, '/dashboard/filters');
  },
  getMetrics: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/metrics', { params, ...config });
    return ensurePlainObject(response.data, '/dashboard/metrics');
  },
  getTasksBreakdown: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/tasks-breakdown', { params, ...config });
    return ensurePlainObject(response.data, '/dashboard/tasks-breakdown');
  },
  getTicketsSeverity: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/tickets-severity', { params, ...config });
    return ensurePlainObject(response.data, '/dashboard/tickets-severity');
  },
  getSlaPerformance: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/sla-performance', { params, ...config });
    return ensurePlainObject(response.data, '/dashboard/sla-performance');
  },
  getProjectProgress: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/project-progress', { params, ...config });
    return ensureArray(response.data, '/dashboard/project-progress');
  },
  getTeamWorkload: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/team-workload', { params, ...config });
    return ensureArray(response.data, '/dashboard/team-workload');
  },
  getPriorityTickets: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/priority-tickets', { params, ...config });
    return ensureArray(response.data, '/dashboard/priority-tickets');
  },
  getActivityTimeline: async (params = {}, config = {}) => {
    const response = await apiClient.get('/dashboard/activity-timeline', { params, ...config });
    return ensureArray(response.data, '/dashboard/activity-timeline');
  },
  exportSummary: async (params = {}, format = 'csv') => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const response = await apiClient.get('/dashboard/export', {
      params: { ...params, format, tz },
      responseType: 'blob',
    });
    const disposition = response.headers ? response.headers['content-disposition'] : null;
    let filename = `workspace-summary-${new Date().toISOString().slice(0, 10)}.${format}`;
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename=["']?([^"';]+)["']?/);
      if (match && match[1]) {
        filename = match[1].trim();
      }
    }
    const blob = new Blob([response.data], {
      type: format === 'pdf' ? 'application/pdf' : 'text/csv;charset=utf-8;',
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    link.parentNode.removeChild(link);
    window.URL.revokeObjectURL(url);
    return true;
  },
};

// WebSocket URL Builder & Lifecycle Helpers
export const buildWebSocketUrl = (path, token) => {
  if (!path || typeof path !== 'string') {
    throw new Error('WebSocket path must be a non-empty string');
  }

  let rawBase = import.meta.env.VITE_WS_URL;
  if (!rawBase || typeof rawBase !== 'string' || !rawBase.trim()) {
    if (typeof window !== 'undefined' && window.location) {
      const isHttps = window.location.protocol === 'https:';
      const wsProto = isHttps ? 'wss:' : 'ws:';
      const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      const host = isLocalhost ? `${window.location.hostname}:8000` : window.location.host;
      rawBase = `${wsProto}//${host}`;
    } else {
      rawBase = 'ws://localhost:8000';
    }
  }

  rawBase = rawBase.trim();

  let targetProtocol = 'ws:';
  let httpEquivalent = rawBase;

  if (rawBase.startsWith('wss://')) {
    targetProtocol = 'wss:';
    httpEquivalent = 'https://' + rawBase.slice(6);
  } else if (rawBase.startsWith('ws://')) {
    targetProtocol = 'ws:';
    httpEquivalent = 'http://' + rawBase.slice(5);
  } else if (rawBase.startsWith('https://')) {
    targetProtocol = 'wss:';
  } else if (rawBase.startsWith('http://')) {
    targetProtocol = 'ws:';
  } else {
    throw new Error(`Unsupported WebSocket base URL protocol: ${rawBase.split('://')[0] || rawBase}`);
  }

  let parsedBase;
  try {
    parsedBase = new URL(httpEquivalent, typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8000');
  } catch (_) {
    throw new Error('Invalid base URL for WebSocket connection');
  }

  // Preserve existing path and query parameters from path argument
  const [pathnamePart, queryPart] = path.split('?');
  const cleanPath = pathnamePart.startsWith('/') ? pathnamePart : `/${pathnamePart}`;
  const basePath = parsedBase.pathname === '/' ? '' : parsedBase.pathname.replace(/\/$/, '');
  const combinedPath = `${basePath}${cleanPath}`;

  const wsUrl = new URL(`${targetProtocol}//${parsedBase.host}${combinedPath}`);

  // Preserve any base URL query parameters
  parsedBase.searchParams.forEach((val, key) => {
    wsUrl.searchParams.set(key, val);
  });

  // Preserve query parameters from path argument
  if (queryPart) {
    const pathParams = new URLSearchParams(queryPart);
    pathParams.forEach((val, key) => {
      wsUrl.searchParams.set(key, val);
    });
  }

  // Safely append JWT token if present without exposing it in logs
  if (token && typeof token === 'string' && token.trim() && token !== 'null' && token !== 'undefined') {
    wsUrl.searchParams.set('token', token.trim());
  }

  return wsUrl.toString();
};

export const safeCloseWebSocket = (ws) => {
  if (!ws || typeof ws.close !== 'function') return;

  // Guard against re-entrancy / infinite recursion
  if (ws._isClosing) return;
  ws._isClosing = true;

  // Run the socket's disposal callback once to disable handlers & state updates
  if (typeof ws._dispose === 'function') {
    const disposeFn = ws._dispose;
    ws._dispose = null;
    try {
      disposeFn();
    } catch (_) {}
  }

  if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
    return;
  }

  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.close(1000, 'Normal component unmount');
    } catch (_) {}
    return;
  }

  if (ws.readyState === WebSocket.CONNECTING) {
    const handleOpen = () => {
      try {
        ws.close(1000, 'Normal component unmount');
      } catch (_) {}
    };

    ws.addEventListener('open', handleOpen, { once: true });

    const handleCleanup = () => {
      ws.removeEventListener('open', handleOpen);
    };
    ws.addEventListener('error', handleCleanup, { once: true });
    ws.addEventListener('close', handleCleanup, { once: true });
  }
};

export const connectDashboardWebSocket = (onMessage, onError, onStatusChange) => {
  const initialToken = localStorage.getItem('access_token');
  if (!initialToken) {
    onStatusChange?.('offline');
    return null;
  }

  let isDisposed = false;
  let currentWs = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let reconnectAttempt = 0;

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (isDisposed) return;
    const latestToken = localStorage.getItem('access_token');
    if (!latestToken) {
      onStatusChange?.('offline');
      return;
    }
    clearTimers();
    const delayMs = Math.min(15000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    onStatusChange?.('reconnecting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!isDisposed) {
        connect();
      }
    }, delayMs);
  };

  const connect = () => {
    if (isDisposed) return;
    const token = localStorage.getItem('access_token');
    if (!token) {
      onStatusChange?.('offline');
      return;
    }

    clearTimers();
    const fullWsUrl = buildWebSocketUrl('/api/v1/dashboard/ws', token);

    try {
      onStatusChange?.('reconnecting');
      const socket = new WebSocket(fullWsUrl);
      currentWs = socket;

      socket._dispose = () => {
        // Marker used by safeCloseWebSocket when closing superseded sockets
      };

      socket.onopen = () => {
        if (isDisposed || currentWs !== socket) {
          try {
            socket.close(1000, 'Normal component unmount');
          } catch (_) {}
          return;
        }
        reconnectAttempt = 0;
        onStatusChange?.('connected');
        heartbeatTimer = setInterval(() => {
          if (!isDisposed && currentWs === socket && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ event: 'ping' }));
            } catch (_) {}
          }
        }, 30000);
      };

      socket.onmessage = (event) => {
        if (isDisposed || currentWs !== socket) return;
        try {
          const data = JSON.parse(event.data);
          if (data?.event === 'workspace_access_revoked') {
            isDisposed = true;
            clearTimers();
            onStatusChange?.('offline');
            try {
              socket.close(1000, 'Workspace access revoked');
            } catch (_) {}
            notifyWorkspaceAccessRevoked({
              code: data?.data?.code || 'membership_suspended',
              message: 'Your workspace access has been suspended or revoked.',
            });
            return;
          }
          if (onMessage) onMessage(data);
        } catch (err) {
          console.error('WebSocket parse error:', err);
        }
      };

      socket.onerror = (err) => {
        if (isDisposed || currentWs !== socket) return;
        if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
        if (onError) onError(err);
      };

      socket.onclose = (closeEvent) => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (isDisposed || currentWs !== socket) return;
        if (closeEvent?.code === 1008) {
          // Authentication / tenant policy failure — do not spin reconnect loop
          isDisposed = true;
          onStatusChange?.('offline');
          if (
            closeEvent?.reason &&
            closeEvent.reason !== 'Invalid or expired token' &&
            closeEvent.reason !== 'Invalid token claims'
          ) {
            notifyWorkspaceAccessRevoked({
              code: closeEvent.reason,
              message: 'Your workspace access has been suspended or revoked.',
            });
          }
          return;
        }
        scheduleReconnect();
      };
    } catch (err) {
      onStatusChange?.('offline');
      if (onError) onError(err);
      scheduleReconnect();
    }
  };

  const handleRevoked = () => {
    controller.close(1000, 'Workspace access revoked');
  };

  const controller = {
    get readyState() {
      return currentWs ? currentWs.readyState : WebSocket.CLOSED;
    },
    close(code = 1000, reason = 'Normal component unmount') {
      isDisposed = true;
      clearTimers();
      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', handleRevoked);
      }
      if (currentWs) {
        try {
          if (currentWs.readyState === WebSocket.OPEN) {
            currentWs.close(code, reason);
          } else if (currentWs.readyState === WebSocket.CONNECTING) {
            const closingWs = currentWs;
            closingWs.addEventListener(
              'open',
              () => {
                try {
                  closingWs.close(code, reason);
                } catch (_) {}
              },
              { once: true }
            );
          }
        } catch (_) {}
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
      clearTimers();
      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', handleRevoked);
      }
    },
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('workspace-access-revoked', handleRevoked);
  }
  connect();
  return controller;
};

// ---------------------------------------------------------------------------
// Notification Services — Batch 2
// ---------------------------------------------------------------------------
export const notificationService = {
  list: async (params = {}) => {
    const response = await apiClient.get('/notifications', { params });
    return response.data;
  },
  getUnreadCount: async () => {
    const response = await apiClient.get('/notifications/unread-count');
    return response.data;
  },
  getInboxCount: async () => {
    const response = await apiClient.get('/notifications/inbox-count');
    return response.data?.inbox_count || 0;
  },
  markRead: async (notificationId) => {
    const response = await apiClient.patch(`/notifications/${notificationId}/read`);
    return response.data;
  },
  markAllRead: async () => {
    const response = await apiClient.patch('/notifications/read-all');
    return response.data;
  },
};

export const connectNotificationsWebSocket = (onMessage, onError, onStatusChange) => {
  const token = localStorage.getItem('access_token');
  if (!token) {
    if (onStatusChange) onStatusChange('closed');
    return null;
  }

  const wsUrl = buildWebSocketUrl('/api/v1/notifications/ws', token);

  let isDisposed = false;
  let ws = null;
  const handleRevoked = () => {
    isDisposed = true;
    if (onStatusChange) onStatusChange('closed');
    if (ws) safeCloseWebSocket(ws);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('workspace-access-revoked', handleRevoked);
  }

  try {
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      if (isDisposed) {
        try {
          ws.close(1000, 'Normal component unmount');
        } catch (_) {}
        return;
      }
      if (onStatusChange) onStatusChange('open');
    };

    ws.onmessage = (event) => {
      if (isDisposed) return;
      try {
        const data = JSON.parse(event.data);
        if (data?.event === 'workspace_access_revoked') {
          isDisposed = true;
          if (onStatusChange) onStatusChange('closed');
          safeCloseWebSocket(ws);
          notifyWorkspaceAccessRevoked({
            code: data?.data?.code || 'membership_suspended',
            message: 'Your workspace access has been suspended or revoked.',
          });
          return;
        }
        if (onMessage) onMessage(data);
      } catch (err) {
        console.error('Notifications WS parse error:', err);
      }
    };

    ws.onerror = (err) => {
      if (isDisposed || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return;
      if (onStatusChange) onStatusChange('closed');
      if (onError) onError(err);
      else console.warn('Notifications WebSocket error:', err);
    };

    ws.onclose = (closeEvent) => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', handleRevoked);
      }
      if (isDisposed) return;
      if (onStatusChange) onStatusChange('closed');
      if (closeEvent?.code === 1008 && closeEvent?.reason && !closeEvent.reason.includes('token')) {
        notifyWorkspaceAccessRevoked({
          code: closeEvent.reason,
          message: 'Your workspace access has been suspended or revoked.',
        });
      }
    };

    ws._dispose = () => {
      isDisposed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', handleRevoked);
      }
    };

    return ws;
  } catch (err) {
    if (onStatusChange) onStatusChange('closed');
    console.warn('Notifications WebSocket unavailable:', err);
    if (onError) onError(err);
    return null;
  }
};

export const supportService = {
  createRequest: async (data) => {
    const response = await apiClient.post('/support/requests', data);
    return response.data;
  },
};

export { projectsService } from './projectsService';
export { taskService, connectTasksWebSocket } from '../modules/tasks/services/taskService';
export { analyticsService } from './analyticsService';
export { auditLogsService } from './auditLogsService';
export { discussionsService } from './discussionsService';
export { filesService } from './filesService';
export { membersService } from './membersService';
export { settingsService } from './settingsService';
export { ticketsService, createTicketsWebSocket } from './ticketsService';
