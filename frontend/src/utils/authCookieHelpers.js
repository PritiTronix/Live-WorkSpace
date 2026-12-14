/**
 * Pure Cookie, Redirect Sanitization & WebSocket URL Helpers (Vite + Node ESM compatible)
 */

export function sanitizeInternalRedirect(rawRedirect) {
  if (typeof rawRedirect !== 'string' || !rawRedirect) return null;
  if (!rawRedirect.startsWith('/') || rawRedirect.startsWith('//')) return null;
  if (rawRedirect.includes('\\') || /[\x00-\x1f\x7f]/.test(rawRedirect)) return null;
  if (rawRedirect.toLowerCase().startsWith('/auth/google/callback')) return null;
  return rawRedirect;
}

export function getCookieValue(name) {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const prefix = `${encodeURIComponent(name)}=`;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return null;
}

export function extractCsrfTokenFromResponse(response) {
  if (!response) return null;
  const bodyToken = response?.data?.csrf_token;
  if (typeof bodyToken === 'string' && bodyToken.trim()) {
    return bodyToken.trim();
  }
  const headers = response?.headers;
  if (headers) {
    const rawHeader =
      typeof headers.get === 'function'
        ? headers.get('x-csrf-token')
        : headers['x-csrf-token'] ?? headers['X-CSRF-Token'];
    if (typeof rawHeader === 'string' && rawHeader.trim()) {
      return rawHeader.trim();
    }
  }
  return null;
}

const WS_SESSION_ENDED_REASONS = new Set([
  'Invalid token claims',
  'Invalid or expired token',
  'Missing authentication token',
  'Session invalidated',
  'Session expired or revoked',
  'User account invalid or inactive',
]);

export function shouldAttemptWsAuthRefresh(closeEvent, hasRetriedAuth = false) {
  return Boolean(
    !hasRetriedAuth &&
      closeEvent?.code === 1008 &&
      closeEvent?.reason === 'Invalid or expired token'
  );
}

export function isWsWorkspaceRevocationClose(closeEvent) {
  if (closeEvent?.code !== 1008 || !closeEvent?.reason) return false;
  if (WS_SESSION_ENDED_REASONS.has(closeEvent.reason)) return false;
  return !String(closeEvent.reason).toLowerCase().includes('token');
}

export const buildWebSocketUrl = (path) => {
  if (!path || typeof path !== 'string') {
    throw new Error('WebSocket path must be a non-empty string');
  }

  let rawBase = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env.VITE_WS_URL : '';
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

  const [pathnamePart, queryPart] = path.split('?');
  const cleanPath = pathnamePart.startsWith('/') ? pathnamePart : `/${pathnamePart}`;
  const basePath = parsedBase.pathname === '/' ? '' : parsedBase.pathname.replace(/\/$/, '');
  const combinedPath = `${basePath}${cleanPath}`;

  const wsUrl = new URL(`${targetProtocol}//${parsedBase.host}${combinedPath}`);

  parsedBase.searchParams.forEach((val, key) => {
    if (key !== 'token') wsUrl.searchParams.set(key, val);
  });

  if (queryPart) {
    const pathParams = new URLSearchParams(queryPart);
    pathParams.forEach((val, key) => {
      if (key !== 'token') wsUrl.searchParams.set(key, val);
    });
  }

  return wsUrl.toString();
};
