import axios from 'axios';
import { resolveApiUrl } from '../utils/apiUrl';
import {
  buildWebSocketUrl,
  extractCsrfTokenFromResponse,
  getCookieValue,
  isWsWorkspaceRevocationClose,
  shouldAttemptWsAuthRefresh,
} from '../utils/authCookieHelpers';

export { resolveApiUrl, buildWebSocketUrl };

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000/api/v1';

export const MEMBERSHIP_REVOCATION_CODES = new Set([
  'membership_suspended',
  'membership_revoked',
  'membership_pending',
  'invitation_pending',
  'organization_required',
]);

export const AUTH_SYNC_CHANNEL = 'lw_auth_sync';

const CSRF_EXEMPT_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
];

let lastRevocationDispatchAt = 0;
let inMemoryUser = null;
let inMemoryCsrfToken = null;
let inFlightMePromise = null;
let inFlightRefreshPromise = null;
let inFlightCsrfPromise = null;
let lastCrossTabRefreshAt = 0;

function syncCsrfFromResponse(response) {
  const token = extractCsrfTokenFromResponse(response);
  if (token) {
    inMemoryCsrfToken = token;
  }
  return token;
}

function isCsrfExemptPath(url = '') {
  return CSRF_EXEMPT_PATHS.some((path) => url.includes(path));
}

function dispatchAuthSessionExpired() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('auth-session-expired'));
  }
}

function broadcastAuthEvent(eventPayload) {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    ch.postMessage(eventPayload);
    ch.close();
  } catch {
    // ignore BroadcastChannel failures in restricted contexts
  }
}

if (typeof BroadcastChannel !== 'undefined') {
  try {
    const syncChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
    syncChannel.onmessage = (msg) => {
      const data = msg?.data;
      if (data?.type === 'refreshed' && typeof data.ts === 'number') {
        lastCrossTabRefreshAt = Math.max(lastCrossTabRefreshAt, data.ts);
        if (typeof data.csrfToken === 'string' && data.csrfToken) {
          inMemoryCsrfToken = data.csrfToken;
        }
      } else if (data?.type === 'logged_out') {
        inMemoryUser = null;
        inMemoryCsrfToken = null;
        inFlightMePromise = null;
        inFlightCsrfPromise = null;
      }
    };
  } catch {
    // ignore BroadcastChannel initialization errors
  }
}

export const clearWorkspaceAuthCache = () => {
  inFlightMePromise = null;
  inFlightCsrfPromise = null;
  inMemoryUser = null;
  inMemoryCsrfToken = null;
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem('access_token');
      localStorage.removeItem('refresh_token');
      localStorage.removeItem('user');
    } catch {}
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
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 25000,
});

apiClient.interceptors.request.use(
  async (config) => {
    const method = (config.method || 'get').toLowerCase();
    const url = String(config.url || '');
    if (!['get', 'head', 'options', 'trace'].includes(method) && !isCsrfExemptPath(url)) {
      let csrfToken = inMemoryCsrfToken || getCookieValue('lw_csrf_token');
      if (!csrfToken) {
        csrfToken = await authService.bootstrapCsrf();
      }
      if (csrfToken) {
        config.headers['X-CSRF-Token'] = csrfToken;
      }
    }
    return config;
  },
  (error) => Promise.reject(error)
);

apiClient.interceptors.response.use(
  (response) => {
    syncCsrfFromResponse(response);
    return response;
  },
  async (error) => {
    const originalRequest = error.config;
    const respCode =
      error.response?.data?.error?.code || error.response?.data?.detail?.code || null;

    if (
      error.response &&
      error.response.status === 403 &&
      respCode === 'csrf_validation_failed' &&
      originalRequest &&
      !originalRequest._csrfRetry &&
      !isCsrfExemptPath(String(originalRequest.url || ''))
    ) {
      originalRequest._csrfRetry = true;
      const refreshedCsrf = await authService.bootstrapCsrf({ force: true });
      if (refreshedCsrf) {
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers['X-CSRF-Token'] = refreshedCsrf;
        return apiClient(originalRequest);
      }
    }

    if (
      error.response &&
      error.response.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      !originalRequest.url?.includes('/auth/login') &&
      !originalRequest.url?.includes('/auth/refresh-token') &&
      !originalRequest.url?.includes('/auth/logout') &&
      !originalRequest.url?.includes('/auth/csrf')
    ) {
      originalRequest._retry = true;
      try {
        await authService.refreshToken();
        return apiClient(originalRequest);
      } catch (refreshError) {
        const refreshStatus = refreshError?.response?.status || refreshError?.status;
        if (refreshStatus === 401 || refreshStatus === 403 || refreshStatus === 422) {
          clearWorkspaceAuthCache();
          dispatchAuthSessionExpired();
        }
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
      if (error.errorCode === 'email_delivery_unavailable' || error.errorCode === 'service_unavailable') {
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

// Authentication & Profile Services (HttpOnly Cookie + In-Memory CSRF)
export const authService = {
  setCurrentUserCache: (user) => {
    inMemoryUser = user || null;
  },
  getCsrfTokenSync: () => inMemoryCsrfToken || getCookieValue('lw_csrf_token'),
  bootstrapCsrf: async ({ force = false, throwOnTransientError = false } = {}) => {
    if (!force && inMemoryCsrfToken) {
      return inMemoryCsrfToken;
    }
    if (!force && inFlightCsrfPromise) {
      return inFlightCsrfPromise;
    }

    const promise = axios
      .get(`${API_BASE_URL}/auth/csrf`, {
        withCredentials: true,
        timeout: 25000,
      })
      .then((response) => syncCsrfFromResponse(response))
      .catch((err) => {
        const status = err?.response?.status;
        const isTransient = !err?.response || (status >= 500 && status <= 599);
        if (isTransient && throwOnTransientError) {
          throw err;
        }
        if (!isTransient) {
          inMemoryCsrfToken = null;
        }
        return null;
      })
      .finally(() => {
        if (inFlightCsrfPromise === promise) {
          inFlightCsrfPromise = null;
        }
      });

    inFlightCsrfPromise = promise;
    return promise;
  },
  login: async (credentials) => {
    inFlightMePromise = null;
    inFlightCsrfPromise = null;
    const response = await apiClient.post('/auth/login', credentials);
    syncCsrfFromResponse(response);
    if (response.data?.user) {
      inMemoryUser = response.data.user;
    }
    clearWorkspaceAuthCachePreserveMemory();
    return response.data;
  },
  refreshToken: async () => {
    if (inFlightRefreshPromise) {
      return inFlightRefreshPromise;
    }

    const executeRefresh = async () => {
      const startedAt = Date.now();
      if (startedAt - lastCrossTabRefreshAt < 2000 && (inMemoryCsrfToken || getCookieValue('lw_csrf_token'))) {
        return { coordinated: true, user: inMemoryUser };
      }

      let csrfToken = inMemoryCsrfToken || getCookieValue('lw_csrf_token');
      if (!csrfToken) {
        csrfToken = await authService.bootstrapCsrf({ force: true, throwOnTransientError: true });
      }
      if (!csrfToken) {
        clearWorkspaceAuthCache();
        dispatchAuthSessionExpired();
        const unauthErr = new Error('Missing or expired authentication session.');
        unauthErr.status = 401;
        unauthErr.cause = '401';
        throw unauthErr;
      }

      try {
        const response = await axios.post(
          `${API_BASE_URL}/auth/refresh-token`,
          undefined,
          {
            withCredentials: true,
            timeout: 25000,
            headers: { 'X-CSRF-Token': csrfToken },
          }
        );
        syncCsrfFromResponse(response);
        if (response.data?.user) {
          inMemoryUser = response.data.user;
        }
        const completedAt = Date.now();
        lastCrossTabRefreshAt = completedAt;
        broadcastAuthEvent({
          type: 'refreshed',
          ts: completedAt,
          csrfToken: inMemoryCsrfToken,
        });
        return response.data;
      } catch (err) {
        const errStatus = err?.response?.status || err?.status;
        if (errStatus === 401 || errStatus === 403 || errStatus === 422) {
          clearWorkspaceAuthCache();
          broadcastAuthEvent({ type: 'logged_out', ts: Date.now() });
          dispatchAuthSessionExpired();
        }
        throw err;
      }
    };

    const runWithLock = async () => {
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        return navigator.locks.request('lw_auth_refresh_lock', async () => executeRefresh());
      }
      return executeRefresh();
    };

    inFlightRefreshPromise = runWithLock().finally(() => {
      inFlightRefreshPromise = null;
    });
    return inFlightRefreshPromise;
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
      inMemoryUser = null;
    }
    if (inFlightMePromise) {
      return inFlightMePromise;
    }
    inFlightMePromise = apiClient
      .get('/auth/me')
      .then((response) => {
        if (response.data) {
          inMemoryUser = response.data;
        }
        return response.data;
      })
      .finally(() => {
        inFlightMePromise = null;
      });
    return inFlightMePromise;
  },
  getCurrentUserSync: () => {
    return inMemoryUser || DEFAULT_USER;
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
        inMemoryUser = data;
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
  logout: async () => {
    inFlightMePromise = null;
    inMemoryUser = null;
    try {
      await apiClient.post('/auth/logout');
    } catch {
      // Ignore network/401 errors during local teardown
    } finally {
      clearWorkspaceAuthCache();
      broadcastAuthEvent({ type: 'logged_out', ts: Date.now() });
    }
  },
  logoutAll: async () => {
    inFlightMePromise = null;
    inMemoryUser = null;
    try {
      await apiClient.post('/auth/logout-all');
    } finally {
      clearWorkspaceAuthCache();
      broadcastAuthEvent({ type: 'logged_out', ts: Date.now() });
    }
  },
  listSessions: async () => {
    const response = await apiClient.get('/auth/sessions');
    return response.data;
  },
  revokeSession: async (sessionId) => {
    const response = await apiClient.delete(`/auth/sessions/${encodeURIComponent(sessionId)}`);
    return response.data;
  },
  switchOrganization: async (organizationId) => {
    inFlightMePromise = null;
    const response = await apiClient.post('/auth/switch-organization', {
      organization_id: organizationId,
    });
    if (response.data?.user) {
      inMemoryUser = response.data.user;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('auth-user-updated', { detail: response.data.user }));
      }
    }
    return response.data;
  },
};

function clearWorkspaceAuthCachePreserveMemory() {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('user');
  } catch {}
}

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

// WebSocket Lifecycle Helpers (cookie-authenticated; URL building delegated to authCookieHelpers)
export const safeCloseWebSocket = (ws) => {
  if (!ws) return;

  // Guard against re-entrancy / infinite recursion
  if (ws._isClosing) return;

  // Functional cleanup contract (e.g., createTicketsWebSocket)
  if (typeof ws === 'function') {
    ws._isClosing = true;
    try {
      ws();
    } catch (_) {}
    return;
  }

  if (typeof ws.close !== 'function') return;

  // Controller wrapper contract (connectDashboardWebSocket, connectNotificationsWebSocket, connectTasksWebSocket)
  if (ws._isWsController || typeof ws.addEventListener !== 'function') {
    ws._isClosing = true;
    try {
      ws.close(1000, 'Normal component unmount');
    } catch (_) {}
    return;
  }

  ws._isClosing = true;

  // Run the native socket's disposal callback once to disable handlers & state updates
  if (typeof ws._dispose === 'function') {
    const disposeFn = ws._dispose;
    ws._dispose = null;
    try {
      disposeFn();
    } catch (_) {}
  }

  const closingState = typeof WebSocket !== 'undefined' ? WebSocket.CLOSING : 2;
  const closedState = typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3;
  const openState = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
  const connectingState = typeof WebSocket !== 'undefined' ? WebSocket.CONNECTING : 0;

  if (ws.readyState === closingState || ws.readyState === closedState) {
    return;
  }

  if (ws.readyState === openState) {
    try {
      ws.close(1000, 'Normal component unmount');
    } catch (_) {}
    return;
  }

  if (ws.readyState === connectingState && typeof ws.addEventListener === 'function') {
    const handleOpen = () => {
      try {
        ws.close(1000, 'Normal component unmount');
      } catch (_) {}
    };

    ws.addEventListener('open', handleOpen, { once: true });

    const handleCleanup = () => {
      if (typeof ws.removeEventListener === 'function') {
        ws.removeEventListener('open', handleOpen);
      }
    };
    ws.addEventListener('error', handleCleanup, { once: true });
    ws.addEventListener('close', handleCleanup, { once: true });
  }
};

export const refreshAuthSessionForWebSocket = async () => {
  try {
    await authService.refreshToken();
    return Boolean(inMemoryUser?.id);
  } catch {
    return false;
  }
};

export const connectDashboardWebSocket = (onMessage, onError, onStatusChange) => {
  if (!inMemoryUser?.id) {
    onStatusChange?.('offline');
    return null;
  }

  let isDisposed = false;
  let currentWs = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let reconnectAttempt = 0;
  let authRefreshAttempted = false;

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
    if (!inMemoryUser?.id) {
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
    if (!inMemoryUser?.id) {
      onStatusChange?.('offline');
      return;
    }

    clearTimers();
    if (currentWs) {
      const prevWs = currentWs;
      currentWs = null;
      safeCloseWebSocket(prevWs);
    }
    const fullWsUrl = buildWebSocketUrl('/api/v1/dashboard/ws');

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
        authRefreshAttempted = false;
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
          if (shouldAttemptWsAuthRefresh(closeEvent, authRefreshAttempted)) {
            authRefreshAttempted = true;
            refreshAuthSessionForWebSocket().then((ok) => {
              if (!isDisposed && ok) {
                scheduleReconnect();
              } else {
                controller._dispose();
                onStatusChange?.('offline');
              }
            });
            return;
          }
          // Authentication / tenant policy failure — do not spin reconnect loop
          controller._dispose();
          onStatusChange?.('offline');
          if (isWsWorkspaceRevocationClose(closeEvent)) {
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
  if (!inMemoryUser?.id) {
    if (onStatusChange) onStatusChange('closed');
    return null;
  }

  const wsUrl = buildWebSocketUrl('/api/v1/notifications/ws');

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
    if (isDisposed || !inMemoryUser?.id) return;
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
          try {
            socket.close(1000, 'Normal component unmount');
          } catch (_) {}
          return;
        }
        authRefreshAttempted = false;
        if (onStatusChange) onStatusChange('open');
      };

      socket.onmessage = (event) => {
        if (isDisposed || currentWs !== socket) return;
        try {
          const data = JSON.parse(event.data);
          if (data?.event === 'workspace_access_revoked') {
            isDisposed = true;
            clearTimer();
            if (onStatusChange) onStatusChange('closed');
            safeCloseWebSocket(socket);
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

      socket.onerror = (err) => {
        if (isDisposed || currentWs !== socket) return;
        if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
        if (onStatusChange) onStatusChange('closed');
        if (onError) onError(err);
        else console.warn('Notifications WebSocket error:', err);
      };

      socket.onclose = (closeEvent) => {
        if (isDisposed || currentWs !== socket) return;
        if (onStatusChange) onStatusChange('closed');
        if (shouldAttemptWsAuthRefresh(closeEvent, authRefreshAttempted)) {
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
        if (closeEvent?.code === 1008) {
          controller._dispose();
          if (isWsWorkspaceRevocationClose(closeEvent)) {
            notifyWorkspaceAccessRevoked({
              code: closeEvent.reason,
              message: 'Your workspace access has been suspended or revoked.',
            });
          }
        }
      };
    } catch (err) {
      if (onStatusChange) onStatusChange('closed');
      console.warn('Notifications WebSocket unavailable:', err);
      if (onError) onError(err);
    }
  };

  const controller = {
    _isWsController: true,
    get readyState() {
      return currentWs ? currentWs.readyState : WebSocket.CLOSED;
    },
    close(code = 1000, reason = 'Normal component unmount') {
      controller._dispose();
      if (onStatusChange) onStatusChange('closed');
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
