/**
 * Shared Multiplexed WebSocket Connection Manager (Vite + Node ESM compatible)
 *
 * Guarantees per-tab stability:
 * - Single underlying WebSocket per logical channelKey within a tab (ref-counted subscribers)
 * - Bounded exponential backoff with jitter and hard retry limits
 * - Clean pause when backend/network is offline, resuming once connectivity recovers
 * - Immediate teardown on unmount, logout, auth session expiration, org switch, and 1008 revocation
 */

import {
  isWsWorkspaceRevocationClose,
  shouldAttemptWsAuthRefresh,
} from './authCookieHelpers';

export const DEFAULT_WS_MAX_RETRIES = 5;
export const DEFAULT_WS_BASE_DELAY_MS = 1000;
export const DEFAULT_WS_MAX_DELAY_MS = 30000;
export const DEFAULT_WS_JITTER_RATIO = 0.25;

const activeChannels = new Map();
let lastBackendReachableNoticeAt = 0;

/**
 * Pure bounded exponential backoff with symmetric jitter.
 */
export function calculateReconnectDelayMs(
  attempt,
  {
    baseDelayMs = DEFAULT_WS_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_WS_MAX_DELAY_MS,
    jitterRatio = DEFAULT_WS_JITTER_RATIO,
    randomFn = Math.random,
  } = {}
) {
  const safeAttempt = Math.max(0, Number.isFinite(attempt) ? attempt : 0);
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt));
  const rawRand = typeof randomFn === 'function' ? randomFn() : Math.random();
  const boundedRand = Math.min(1, Math.max(0, Number.isFinite(rawRand) ? rawRand : 0.5));
  const jitterFactor = 1 + (boundedRand * 2 - 1) * jitterRatio;
  return Math.round(Math.min(maxDelayMs, Math.max(100, exponential * jitterFactor)));
}

/**
 * Safe WebSocket teardown that handles CONNECTING sockets without throwing or leaking listeners.
 */
export function safeCloseSocket(ws) {
  if (!ws || ws._isClosing) return;
  if (typeof ws.close !== 'function') return;

  if (ws._isWsController || typeof ws.addEventListener !== 'function') {
    ws._isClosing = true;
    try {
      ws.close(1000, 'Normal component unmount');
    } catch (_) {}
    return;
  }

  ws._isClosing = true;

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
}

/**
 * Signal offline-paused WebSocket channels that HTTP API reachability returned.
 */
export function notifyWsBackendReachable() {
  if (typeof window === 'undefined' || activeChannels.size === 0) return;
  const now = Date.now();
  if (now - lastBackendReachableNoticeAt < 2000) return;
  const hasPausedChannel = Array.from(activeChannels.values()).some(
    (ch) => ch.isOfflinePaused && !ch.httpRecoveryConsumed
  );
  if (!hasPausedChannel) return;
  lastBackendReachableNoticeAt = now;
  try {
    window.dispatchEvent(new CustomEvent('ws-backend-reachable'));
  } catch (_) {}
}

/**
 * Inspect active channels (for diagnostics & automated tests).
 */
export function getActiveWsChannelStats() {
  const stats = {};
  for (const [key, ch] of activeChannels.entries()) {
    stats[key] = {
      subscriberCount: ch.subscribers.size,
      reconnectAttempt: ch.reconnectAttempt,
      isOfflinePaused: ch.isOfflinePaused,
      status: ch.status,
      readyState: ch.currentWs ? ch.currentWs.readyState : (typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3),
    };
  }
  return stats;
}

/**
 * Immediately close and dispose every active WebSocket channel in this tab.
 */
export function disposeAllManagedWebSockets(reason = 'Session ended') {
  for (const channel of [...activeChannels.values()]) {
    channel.dispose(reason);
  }
}

function getOrCreateChannel(config) {
  const existing = activeChannels.get(config.channelKey);
  if (existing && !existing.isDisposed) {
    return existing;
  }

  const maxRetries = Number.isFinite(config.maxRetries) ? Math.max(0, config.maxRetries) : DEFAULT_WS_MAX_RETRIES;
  const baseDelayMs = Number.isFinite(config.baseDelayMs) ? config.baseDelayMs : DEFAULT_WS_BASE_DELAY_MS;
  const maxDelayMs = Number.isFinite(config.maxDelayMs) ? config.maxDelayMs : DEFAULT_WS_MAX_DELAY_MS;
  const jitterRatio = Number.isFinite(config.jitterRatio) ? config.jitterRatio : DEFAULT_WS_JITTER_RATIO;
  const heartbeatIntervalMs = Number.isFinite(config.heartbeatIntervalMs) ? config.heartbeatIntervalMs : 0;

  let nextSubscriberId = 1;

  const channel = {
    channelKey: config.channelKey,
    url: config.url,
    isDisposed: false,
    isOfflinePaused: false,
    httpRecoveryConsumed: false,
    status: 'offline',
    currentWs: null,
    reconnectTimer: null,
    heartbeatTimer: null,
    reconnectAttempt: 0,
    authRefreshAttempted: false,
    subscribers: new Map(),

    clearTimers() {
      if (channel.reconnectTimer) {
        clearTimeout(channel.reconnectTimer);
        channel.reconnectTimer = null;
      }
      if (channel.heartbeatTimer) {
        clearInterval(channel.heartbeatTimer);
        channel.heartbeatTimer = null;
      }
    },

    emitStatus(logicalStatus) {
      channel.status = logicalStatus;
      for (const sub of [...channel.subscribers.values()]) {
        if (typeof sub.onStatusChange === 'function') {
          try {
            sub.onStatusChange(sub.mapStatus(logicalStatus));
          } catch (_) {}
        }
      }
    },

    emitMessage(payload) {
      for (const sub of [...channel.subscribers.values()]) {
        if (typeof sub.onMessage === 'function') {
          try {
            sub.onMessage(payload);
          } catch (_) {}
        }
      }
    },

    emitError(err) {
      for (const sub of [...channel.subscribers.values()]) {
        if (typeof sub.onError === 'function') {
          try {
            sub.onError(err);
          } catch (_) {}
        }
      }
    },

    scheduleReconnect() {
      if (channel.isDisposed || channel.subscribers.size === 0) return;

      if (typeof config.isSessionActive === 'function' && !config.isSessionActive()) {
        channel.dispose('Missing active authentication session');
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        channel.clearTimers();
        channel.isOfflinePaused = true;
        channel.emitStatus('offline');
        return;
      }

      if (channel.reconnectAttempt >= maxRetries) {
        channel.clearTimers();
        channel.isOfflinePaused = true;
        channel.emitStatus('offline');
        return;
      }

      channel.clearTimers();
      const delayMs = calculateReconnectDelayMs(channel.reconnectAttempt, {
        baseDelayMs,
        maxDelayMs,
        jitterRatio,
      });
      channel.reconnectAttempt += 1;
      channel.emitStatus('reconnecting');

      channel.reconnectTimer = setTimeout(() => {
        channel.reconnectTimer = null;
        if (!channel.isDisposed && channel.subscribers.size > 0) {
          channel.connect();
        }
      }, delayMs);
    },

    connect() {
      if (channel.isDisposed || channel.subscribers.size === 0) return;

      if (typeof config.isSessionActive === 'function' && !config.isSessionActive()) {
        channel.emitStatus('offline');
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        channel.isOfflinePaused = true;
        channel.emitStatus('offline');
        return;
      }

      channel.clearTimers();
      channel.isOfflinePaused = false;

      if (channel.currentWs) {
        const prevWs = channel.currentWs;
        channel.currentWs = null;
        safeCloseSocket(prevWs);
      }

      try {
        channel.emitStatus('reconnecting');
        const socket = new WebSocket(channel.url);
        channel.currentWs = socket;
        socket._dispose = () => {};

        socket.onopen = () => {
          if (channel.isDisposed || channel.currentWs !== socket || channel.subscribers.size === 0) {
            safeCloseSocket(socket);
            return;
          }
          channel.reconnectAttempt = 0;
          channel.authRefreshAttempted = false;
          channel.isOfflinePaused = false;
          channel.httpRecoveryConsumed = false;
          channel.emitStatus('connected');

          if (heartbeatIntervalMs > 0) {
            channel.heartbeatTimer = setInterval(() => {
              if (!channel.isDisposed && channel.currentWs === socket && socket.readyState === WebSocket.OPEN) {
                try {
                  socket.send(JSON.stringify({ event: 'ping' }));
                } catch (_) {}
              }
            }, heartbeatIntervalMs);
          }
        };

        socket.onmessage = (event) => {
          if (channel.isDisposed || channel.currentWs !== socket) return;
          try {
            const parsed = JSON.parse(event.data);
            if (parsed?.event === 'workspace_access_revoked') {
              channel.dispose('Workspace access revoked');
              if (typeof config.onRevoked === 'function') {
                config.onRevoked({
                  code: parsed?.data?.code || 'membership_suspended',
                  message: 'Your workspace access has been suspended or revoked.',
                });
              }
              return;
            }
            channel.emitMessage(parsed);
          } catch (_) {}
        };

        socket.onerror = (err) => {
          if (channel.isDisposed || channel.currentWs !== socket) return;
          const closing = typeof WebSocket !== 'undefined' ? WebSocket.CLOSING : 2;
          const closed = typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3;
          if (socket.readyState === closing || socket.readyState === closed) return;
          channel.emitError(err);
        };

        socket.onclose = (closeEvent) => {
          if (channel.heartbeatTimer) {
            clearInterval(channel.heartbeatTimer);
            channel.heartbeatTimer = null;
          }
          if (channel.isDisposed || channel.currentWs !== socket) return;
          channel.currentWs = null;

          if (closeEvent?.code === 1008) {
            if (shouldAttemptWsAuthRefresh(closeEvent, channel.authRefreshAttempted)) {
              channel.authRefreshAttempted = true;
              const refreshPromise =
                typeof config.refreshAuth === 'function'
                  ? config.refreshAuth()
                  : Promise.resolve(false);
              refreshPromise.then((ok) => {
                if (!channel.isDisposed && ok && channel.subscribers.size > 0) {
                  channel.scheduleReconnect();
                } else {
                  channel.dispose('Authentication refresh failed');
                }
              });
              return;
            }

            channel.dispose(closeEvent.reason || 'Policy closure');
            if (isWsWorkspaceRevocationClose(closeEvent) && typeof config.onRevoked === 'function') {
              config.onRevoked({
                code: closeEvent.reason,
                message: 'Your workspace access has been suspended or revoked.',
              });
            }
            return;
          }

          if (closeEvent && (closeEvent.code === 1000 || closeEvent.code === 1003)) {
            channel.dispose(closeEvent.reason || 'Normal closure');
            return;
          }

          channel.scheduleReconnect();
        };
      } catch (err) {
        channel.emitError(err);
        channel.scheduleReconnect();
      }
    },

    handleRevoked() {
      channel.dispose('Workspace access revoked');
    },

    handleSessionExpired() {
      channel.dispose('Authentication session expired');
    },

    handleOnlineResume() {
      if (channel.isDisposed || channel.subscribers.size === 0 || !channel.isOfflinePaused) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof config.isSessionActive === 'function' && !config.isSessionActive()) return;
      channel.reconnectAttempt = 0;
      channel.authRefreshAttempted = false;
      channel.isOfflinePaused = false;
      channel.httpRecoveryConsumed = false;
      channel.connect();
    },

    handleHttpReachableProbe() {
      if (
        channel.isDisposed ||
        channel.subscribers.size === 0 ||
        !channel.isOfflinePaused ||
        channel.httpRecoveryConsumed
      ) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof config.isSessionActive === 'function' && !config.isSessionActive()) return;
      // Permit a single probe without resetting the exhausted retry budget if WS remains unavailable
      channel.httpRecoveryConsumed = true;
      channel.isOfflinePaused = false;
      channel.connect();
    },

    dispose(reason = 'Normal component unmount') {
      if (channel.isDisposed) return;
      channel.isDisposed = true;
      channel.isOfflinePaused = false;
      channel.httpRecoveryConsumed = false;
      channel.clearTimers();

      if (activeChannels.get(channel.channelKey) === channel) {
        activeChannels.delete(channel.channelKey);
      }

      if (typeof window !== 'undefined') {
        window.removeEventListener('workspace-access-revoked', channel.handleRevoked);
        window.removeEventListener('auth-session-expired', channel.handleSessionExpired);
        window.removeEventListener('online', channel.handleOnlineResume);
        window.removeEventListener('ws-backend-reachable', channel.handleHttpReachableProbe);
      }

      channel.emitStatus('offline');
      channel.subscribers.clear();

      if (channel.currentWs) {
        const closingWs = channel.currentWs;
        channel.currentWs = null;
        if (closingWs.readyState === WebSocket.OPEN) {
          try {
            closingWs.close(1000, reason);
          } catch (_) {
            safeCloseSocket(closingWs);
          }
        } else {
          safeCloseSocket(closingWs);
        }
      }
    },

    addSubscriber({ onMessage, onError, onStatusChange, mapStatus }) {
      const id = nextSubscriberId++;
      const sub = { id, onMessage, onError, onStatusChange, mapStatus };
      const wasEmpty = channel.subscribers.size === 0;
      channel.subscribers.set(id, sub);

      if (wasEmpty) {
        channel.connect();
      } else {
        if (typeof sub.onStatusChange === 'function') {
          try {
            sub.onStatusChange(sub.mapStatus(channel.status));
          } catch (_) {}
        }
        // If paused offline with an unconsumed probe, allow at most one single probe (no retry-budget reset)
        if (
          channel.isOfflinePaused &&
          !channel.httpRecoveryConsumed &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          channel.handleHttpReachableProbe();
        }
      }

      const removeSubscriber = () => {
        if (!channel.subscribers.has(id)) return;
        channel.subscribers.delete(id);
        if (typeof sub.onStatusChange === 'function') {
          try {
            sub.onStatusChange(sub.mapStatus('offline'));
          } catch (_) {}
        }
        if (channel.subscribers.size === 0) {
          channel.dispose('Normal component unmount');
        }
      };

      return { id, removeSubscriber };
    },
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('workspace-access-revoked', channel.handleRevoked);
    window.addEventListener('auth-session-expired', channel.handleSessionExpired);
    window.addEventListener('online', channel.handleOnlineResume);
    window.addEventListener('ws-backend-reachable', channel.handleHttpReachableProbe);
  }

  activeChannels.set(config.channelKey, channel);
  return channel;
}

/**
 * Subscribe to a managed shared WebSocket channel.
 */
export function subscribeToManagedWebSocket({
  channelKey,
  url,
  isSessionActive,
  maxRetries = DEFAULT_WS_MAX_RETRIES,
  baseDelayMs = DEFAULT_WS_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_WS_MAX_DELAY_MS,
  jitterRatio = DEFAULT_WS_JITTER_RATIO,
  heartbeatIntervalMs = 0,
  statusMap = { connected: 'connected', reconnecting: 'reconnecting', offline: 'offline' },
  returnMode = 'controller',
  onMessage,
  onError,
  onStatusChange,
  refreshAuth,
  onRevoked,
}) {
  if (typeof isSessionActive === 'function' && !isSessionActive()) {
    const mappedOffline = statusMap.offline;
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(mappedOffline);
      } catch (_) {}
    }
    if (returnMode === 'function') {
      const noopCleanup = () => {};
      noopCleanup.close = noopCleanup;
      return noopCleanup;
    }
    return null;
  }

  const mapStatus = (logical) => {
    if (logical === 'connected') return statusMap.connected;
    if (logical === 'reconnecting') return statusMap.reconnecting;
    return statusMap.offline;
  };

  const channel = getOrCreateChannel({
    channelKey: channelKey || url,
    url,
    isSessionActive,
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    jitterRatio,
    heartbeatIntervalMs,
    refreshAuth,
    onRevoked,
  });

  const { removeSubscriber } = channel.addSubscriber({
    onMessage,
    onError,
    onStatusChange,
    mapStatus,
  });

  if (returnMode === 'function') {
    const cleanup = () => {
      removeSubscriber();
    };
    cleanup.close = cleanup;
    cleanup._isWsController = true;
    return cleanup;
  }

  const controller = {
    _isWsController: true,
    get readyState() {
      const closed = typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3;
      return channel.currentWs ? channel.currentWs.readyState : closed;
    },
    close() {
      removeSubscriber();
    },
    addEventListener(type, listener, options) {
      channel.currentWs?.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      channel.currentWs?.removeEventListener(type, listener, options);
    },
    _dispose() {
      removeSubscriber();
    },
  };

  return controller;
}
