import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url)); // kept for context
void __dirname;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith('file:') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.includes('/frontend/src/') && url.endsWith('.js')) {
      const source = fs
        .readFileSync(fileURLToPath(url), 'utf8')
        .replaceAll('import.meta.env', '({ VITE_API_BASE_URL: "http://localhost:8000/api/v1", MODE: "test", DEV: false, PROD: true })');
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.listeners = new Map();
    this.closeCalls = [];
    this.sentMessages = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  send(data) {
    this.sentMessages.push(data);
  }

  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason });
    this.readyState = MockWebSocket.CLOSED;
    const ev = { code, reason };
    this.onclose?.(ev);
    for (const fn of [...(this.listeners.get('close') || [])]) {
      fn(ev);
    }
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    const ev = {};
    this.onopen?.(ev);
    for (const fn of [...(this.listeners.get('open') || [])]) {
      fn(ev);
    }
  }
}

const windowListeners = new Map();
globalThis.WebSocket = MockWebSocket;
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};
globalThis.window = {
  location: { origin: 'http://localhost:3000', protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' },
  addEventListener(type, fn) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn);
  },
  dispatchEvent(ev) {
    for (const fn of [...(windowListeners.get(ev.type) || [])]) {
      fn(ev);
    }
    return true;
  },
};
globalThis.document = { cookie: '' };
globalThis.localStorage = { removeItem() {} };

const RealBroadcastChannel = globalThis.BroadcastChannel;
const openedChannels = [];
if (RealBroadcastChannel) {
  globalThis.BroadcastChannel = class TrackedBroadcastChannel extends RealBroadcastChannel {
    constructor(name) {
      super(name);
      this.unref?.();
      openedChannels.push(this);
    }
  };
}
test.after(() => {
  while (openedChannels.length > 0) {
    try {
      openedChannels.pop().close();
    } catch {}
  }
});

const apiMod = await import('./api.js');
const {
  apiClient,
  authService,
  safeCloseWebSocket,
  connectDashboardWebSocket,
  connectNotificationsWebSocket,
  connectTasksWebSocket,
  createTicketsWebSocket,
  getCurrentUserSync,
} = apiMod;
void getCurrentUserSync;
const { calculateReconnectDelayMs, getActiveWsChannelStats, disposeAllManagedWebSockets } = await import(
  '../utils/wsConnectionManager.js'
);

apiClient.defaults.adapter = async (config) => {
  if (config.url?.includes('/auth/me')) {
    return { status: 200, data: { id: 'usr_test_1', organization_id: 'org_test_1', role: 'owner' }, headers: {}, config };
  }
  if (config.url?.includes('/auth/refresh-token')) {
    return { status: 401, data: { detail: 'Session expired' }, headers: {}, config };
  }
  return { status: 200, data: {}, headers: {}, config };
};

test('safeCloseWebSocket handles null, native WebSocket states, and wrapper objects without throwing', () => {
  assert.doesNotThrow(() => safeCloseWebSocket(null));
  assert.doesNotThrow(() => safeCloseWebSocket(undefined));
  assert.doesNotThrow(() => safeCloseWebSocket({}));

  // Wrapper lacking addEventListener must fall back cleanly to .close() without TypeError
  let closedCount = 0;
  const legacyWrapper = {
    readyState: MockWebSocket.CONNECTING,
    close() {
      closedCount += 1;
    },
  };
  assert.doesNotThrow(() => safeCloseWebSocket(legacyWrapper));
  assert.equal(closedCount, 1);
  assert.doesNotThrow(() => safeCloseWebSocket(legacyWrapper));
  assert.equal(closedCount, 1);

  // Native CONNECTING WebSocket closes on open and disposes once
  let disposedCount = 0;
  const nativeConnecting = new MockWebSocket('ws://localhost:8000/api/v1/test');
  nativeConnecting._dispose = () => {
    disposedCount += 1;
  };
  safeCloseWebSocket(nativeConnecting);
  assert.equal(disposedCount, 1);
  assert.equal(nativeConnecting.closeCalls.length, 0);
  nativeConnecting.emitOpen();
  assert.equal(nativeConnecting.closeCalls.length, 1);
  assert.equal(nativeConnecting.closeCalls[0].code, 1000);
});

test('BUG-005 StrictMode/unmount: connectNotificationsWebSocket closes cleanly via safeCloseWebSocket while CONNECTING', async () => {
  MockWebSocket.instances = [];
  windowListeners.clear();
  await authService.getMe({ force: true });

  const ctrl = connectNotificationsWebSocket(() => {});
  assert.ok(ctrl);
  assert.equal(typeof ctrl.addEventListener, 'function');
  assert.equal(typeof ctrl.removeEventListener, 'function');
  assert.equal(MockWebSocket.instances.length, 1);
  const rawWs = MockWebSocket.instances[0];
  assert.equal(rawWs.readyState, MockWebSocket.CONNECTING);
  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 1);

  // Exact failure path in DashboardLayout & useNotifications cleanup: safeCloseWebSocket(ctrl) before open
  assert.doesNotThrow(() => safeCloseWebSocket(ctrl));
  // Repeated cleanup is idempotent
  assert.doesNotThrow(() => safeCloseWebSocket(ctrl));

  // Window listener is removed cleanly
  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 0);

  // When underlying socket completes handshake after unmount, it closes immediately without dispatching onMessage
  rawWs.emitOpen();
  assert.equal(rawWs.closeCalls.length, 1);
  assert.equal(rawWs.closeCalls[0].code, 1000);
});

test('connectDashboardWebSocket & connectTasksWebSocket & createTicketsWebSocket clean up timers, sockets, and listeners', async () => {
  MockWebSocket.instances = [];
  windowListeners.clear();
  await authService.getMe({ force: true });

  const dashCtrl = connectDashboardWebSocket(() => {});
  const taskCtrl = connectTasksWebSocket(() => {});
  const ticketCleanup = createTicketsWebSocket('org_test_1', () => {}, () => {});

  assert.equal(MockWebSocket.instances.length, 3);
  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 3);

  const [dashWs, taskWs, ticketWs] = MockWebSocket.instances;

  assert.doesNotThrow(() => safeCloseWebSocket(dashCtrl));
  assert.doesNotThrow(() => safeCloseWebSocket(taskCtrl));
  assert.doesNotThrow(() => safeCloseWebSocket(ticketCleanup));

  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 0);

  dashWs.emitOpen();
  taskWs.emitOpen();
  ticketWs.emitOpen();

  assert.equal(dashWs.closeCalls.length, 1);
  assert.equal(taskWs.closeCalls.length, 1);
  assert.equal(ticketWs.closeCalls.length, 1);
});

test('session policy revocation (1008) stops reconnects and removes window listener', async () => {
  MockWebSocket.instances = [];
  windowListeners.clear();
  await authService.getMe({ force: true });

  let revokedEvents = 0;
  window.addEventListener('workspace-access-revoked', () => {
    revokedEvents += 1;
  });

  const ctrl = connectNotificationsWebSocket(() => {});
  const rawWs = MockWebSocket.instances[0];
  rawWs.emitOpen();
  rawWs.close(1008, 'membership_suspended');

  assert.equal(revokedEvents, 1);
  // Only our test listener should remain; controller's handleRevoked listener must be removed
  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 1);
  safeCloseWebSocket(ctrl);
});

test('BUG-006 refreshToken deduplicates concurrent refreshes, avoids 422 body, and preserves session on 503', async () => {
  await authService.getMe({ force: true });
  assert.equal(authService.getCurrentUserSync().id, 'usr_test_1');

  let sessionExpiredEvents = 0;
  window.addEventListener('auth-session-expired', () => {
    sessionExpiredEvents += 1;
  });

  // Ensure Axios respects custom adapter for raw axios.post(/auth/refresh-token) too
  const axiosMod = await import('axios');
  const prevGlobalAdapter = axiosMod.default.defaults.adapter;
  let refreshCalls = 0;
  let mode = 'ok';
  let observedPayloads = [];

  axiosMod.default.defaults.adapter = async (config) => {
    if (config.url?.includes('/auth/csrf')) {
      if (mode === 'csrf_503') {
        const err = new Error('Service Unavailable');
        err.response = { status: 503, data: { error: { code: 'service_unavailable' } }, headers: {}, config };
        err.config = config;
        throw err;
      }
      return {
        status: 200,
        data: { csrf_token: 'csrf_fresh_15', session_id: 's15' },
        headers: { 'x-csrf-token': 'csrf_fresh_15' },
        config,
      };
    }
    if (config.url?.includes('/auth/refresh-token')) {
      refreshCalls += 1;
      observedPayloads.push(config.data);
      if (mode === 'refresh_503') {
        const err = new Error('DB unavailable');
        err.response = { status: 503, data: { error: { code: 'service_unavailable' } }, headers: {}, config };
        err.config = config;
        throw err;
      }
      if (mode === 'refresh_401') {
        const err = new Error('Expired');
        err.response = { status: 401, data: { detail: 'Session expired' }, headers: {}, config };
        err.config = config;
        throw err;
      }
      return {
        status: 200,
        data: {
          token_type: 'cookie',
          session_id: 's15',
          csrf_token: 'csrf_rotated_15',
          user: { id: 'usr_test_1', organization_id: 'org_test_1', role: 'owner' },
        },
        headers: { 'x-csrf-token': 'csrf_rotated_15' },
        config,
      };
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  const origDateNow = Date.now;
  let fakeNow = origDateNow();
  Date.now = () => fakeNow;

  try {
    // 1. Concurrent cookie-based refreshes coalesce into a single POST with no invalid {} body
    mode = 'ok';
    const [r1, r2] = await Promise.all([authService.refreshToken(), authService.refreshToken()]);
    assert.equal(refreshCalls, 1);
    assert.equal(r1.session_id, 's15');
    assert.equal(r2.session_id, 's15');
    assert.equal(observedPayloads[0], undefined);
    assert.equal(sessionExpiredEvents, 0);

    // 2. Temporary 503 DB unavailability on refresh MUST NOT clear inMemoryUser or expire session
    fakeNow += 3000;
    mode = 'refresh_503';
    await assert.rejects(() => authService.refreshToken());
    assert.equal(authService.getCurrentUserSync().id, 'usr_test_1');
    assert.equal(sessionExpiredEvents, 0);

    // 3. Explicit 401 invalid session DOES clear user cache & emit auth-session-expired
    fakeNow += 3000;
    mode = 'refresh_401';
    await assert.rejects(() => authService.refreshToken());
    assert.equal(authService.getCurrentUserSync().id, '');
    assert.equal(sessionExpiredEvents, 1);
  } finally {
    Date.now = origDateNow;
    axiosMod.default.defaults.adapter = prevGlobalAdapter;
  }
});

test('BUG-007 WS backoff with jitter stops at max retries on backend outage and resumes on connectivity recovery', async () => {
  disposeAllManagedWebSockets('test reset');
  MockWebSocket.instances = [];
  windowListeners.clear();
  await authService.getMe({ force: true });

  // Deterministic check of bounded exponential backoff + jitter
  assert.equal(calculateReconnectDelayMs(0, { randomFn: () => 0.5 }), 1000);
  assert.equal(calculateReconnectDelayMs(1, { randomFn: () => 0.5 }), 2000);
  assert.equal(calculateReconnectDelayMs(2, { randomFn: () => 0.5 }), 4000);
  assert.equal(calculateReconnectDelayMs(3, { randomFn: () => 0.5 }), 8000);
  assert.equal(calculateReconnectDelayMs(4, { randomFn: () => 0.5 }), 16000);
  assert.equal(calculateReconnectDelayMs(10, { randomFn: () => 1 }), 30000);
  const lowJitter = calculateReconnectDelayMs(0, { randomFn: () => 0 });
  const highJitter = calculateReconnectDelayMs(0, { randomFn: () => 1 });
  assert.ok(lowJitter >= 750 && lowJitter <= 1250);
  assert.ok(highJitter >= 750 && highJitter <= 1250 && highJitter > lowJitter);

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  let nextTimerId = 1;
  globalThis.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    scheduled.push({ id, fn, delay, cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const item = scheduled.find((t) => t.id === id);
    if (item) item.cleared = true;
  };

  try {
    const statuses = [];
    const ticketStatuses = [];
    const dashCtrl = connectDashboardWebSocket(() => {}, () => {}, (s) => statuses.push(s));
    const ticketCleanup = createTicketsWebSocket('org_test_1', () => {}, (s) => ticketStatuses.push(s));

    // Initial connection for each channel
    assert.equal(MockWebSocket.instances.length, 2);

    // Exhaust all 5 reconnect cycles on both channels (ERR_CONNECTION_REFUSED / close 1006)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      for (const sock of MockWebSocket.instances.slice(-2)) {
        sock.close(1006, 'Connection refused');
      }
      const pending = scheduled.filter((t) => !t.cleared && typeof t.fn === 'function');
      assert.equal(pending.length, 2);
      // Consume timers to trigger next attempt
      for (const timer of pending) {
        timer.cleared = true;
        timer.fn();
      }
    }

    // 6th failure (after 5 retries) must stop scheduling and pause offline
    for (const sock of MockWebSocket.instances.slice(-2)) {
      sock.close(1006, 'Connection refused');
    }
    const remainingPending = scheduled.filter((t) => !t.cleared);
    assert.equal(remainingPending.length, 0);
    assert.equal(MockWebSocket.instances.length, 12); // (1 initial + 5 retries) * 2 channels
    assert.equal(statuses[statuses.length - 1], 'offline');
    assert.equal(ticketStatuses[ticketStatuses.length - 1], false);

    // Recovery on browser online / backend reachable wakes paused channels once and resets attempt counter
    window.dispatchEvent(new CustomEvent('online'));
    assert.equal(MockWebSocket.instances.length, 14);
    for (const sock of MockWebSocket.instances.slice(-2)) {
      sock.emitOpen();
    }
    assert.equal(statuses[statuses.length - 1], 'connected');
    assert.equal(ticketStatuses[ticketStatuses.length - 1], true);

    // Exhausted retry budget must allow at most one HTTP-triggered probe; repeated HTTP 200 polls must NOT reset retry limit when WS stays down
    safeCloseWebSocket(dashCtrl);
    safeCloseWebSocket(ticketCleanup);

    windowListeners.clear();
    MockWebSocket.instances = [];
    const dash2Statuses = [];
    const dash2Ctrl = connectDashboardWebSocket(() => {}, () => {}, (s) => dash2Statuses.push(s));
    assert.equal(MockWebSocket.instances.length, 1);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      MockWebSocket.instances[MockWebSocket.instances.length - 1].close(1006, 'WS down');
      const nextTimers = scheduled.filter((t) => !t.cleared && typeof t.fn === 'function');
      assert.equal(nextTimers.length, 1);
      for (const timer of nextTimers) {
        timer.cleared = true;
        timer.fn();
      }
    }
    MockWebSocket.instances[MockWebSocket.instances.length - 1].close(1006, 'WS still down');
    assert.equal(MockWebSocket.instances.length, 6);
    assert.equal(dash2Statuses[dash2Statuses.length - 1], 'offline');

    // First successful HTTP response triggers a single probe WITHOUT resetting reconnectAttempt
    await apiClient.get('/tickets/pending-acknowledgments');
    assert.equal(MockWebSocket.instances.length, 7);
    MockWebSocket.instances[MockWebSocket.instances.length - 1].close(1006, 'WS endpoint still unavailable');
    assert.equal(scheduled.filter((t) => !t.cleared).length, 0);

    // Wait >2s throttle window cleanly and trigger multiple HTTP polling 200s -> 0 more WS connections!
    const realDateNow = Date.now;
    let fakePollNow = realDateNow() + 5000;
    Date.now = () => fakePollNow;
    try {
      for (let i = 0; i < 4; i += 1) {
        fakePollNow += 15000;
        await apiClient.get('/tickets/pending-acknowledgments');
      }
      assert.equal(MockWebSocket.instances.length, 7);
      assert.equal(scheduled.filter((t) => !t.cleared).length, 0);
    } finally {
      Date.now = realDateNow;
    }

    safeCloseWebSocket(dash2Ctrl);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    disposeAllManagedWebSockets('test end');
  }
});

test('BUG-007 deduplicates concurrent same-tab WS connections and tears down on logout/org switch/session expiry', async () => {
  disposeAllManagedWebSockets('test reset');
  MockWebSocket.instances = [];
  windowListeners.clear();
  await authService.getMe({ force: true });

  // Duplicate subscriptions in the same tab reuse ONE socket per channel
  const dash1 = connectDashboardWebSocket(() => {});
  const dash2 = connectDashboardWebSocket(() => {});
  const ticket1 = createTicketsWebSocket('org_test_1', () => {}, () => {});
  const ticket2 = createTicketsWebSocket('org_test_1', () => {}, () => {});
  const notif1 = connectNotificationsWebSocket(() => {});
  const notif2 = connectNotificationsWebSocket(() => {});

  assert.equal(MockWebSocket.instances.length, 3);
  for (const ws of MockWebSocket.instances) ws.emitOpen();

  // Closing one subscriber must NOT close the shared socket for the remaining subscriber
  safeCloseWebSocket(dash1);
  safeCloseWebSocket(ticket1);
  safeCloseWebSocket(notif1);
  assert.equal(MockWebSocket.instances[0].closeCalls.length, 0);
  assert.equal(MockWebSocket.instances[1].closeCalls.length, 0);
  assert.equal(MockWebSocket.instances[2].closeCalls.length, 0);

  // Session expiration / logout disposes all remaining sockets & listeners cleanly
  window.dispatchEvent(new CustomEvent('auth-session-expired'));
  assert.equal(MockWebSocket.instances[0].closeCalls.length, 1);
  assert.equal(MockWebSocket.instances[1].closeCalls.length, 1);
  assert.equal(MockWebSocket.instances[2].closeCalls.length, 1);
  assert.deepEqual(getActiveWsChannelStats(), {});
  assert.equal(windowListeners.get('workspace-access-revoked')?.size || 0, 0);

  safeCloseWebSocket(dash2);
  safeCloseWebSocket(ticket2);
  safeCloseWebSocket(notif2);
});

test('BUG-007 prevents 401 /auth/csrf retry cascades when session is confirmed unauthenticated', async () => {
  await authService.getMe({ force: true });
  const prevAdapter = apiClient.defaults.adapter;
  const axiosMod = await import('axios');
  const prevAxiosAdapter = axiosMod.default.defaults.adapter;

  let meCalls = 0;
  let memberMeCalls = 0;
  let userMeCalls = 0;
  let csrfCalls = 0;

  apiClient.defaults.adapter = async (config) => {
    if (config.url?.includes('/auth/me')) {
      meCalls += 1;
      const err = new Error('Unauthorized');
      err.response = { status: 401, data: { detail: 'Unauthorized' }, headers: {}, config };
      err.config = config;
      throw err;
    }
    if (config.url?.includes('/members/me')) memberMeCalls += 1;
    if (config.url?.includes('/users/me')) userMeCalls += 1;
    return { status: 200, data: {}, headers: {}, config };
  };
  axiosMod.default.defaults.adapter = async (config) => {
    if (config.url?.includes('/auth/csrf')) {
      csrfCalls += 1;
      const err = new Error('Unauthorized');
      err.response = { status: 401, data: { detail: 'Active authentication session required' }, headers: {}, config };
      err.config = config;
      throw err;
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  try {
    // First unauthenticated check probes refresh/csrf once, confirms unauthenticated, and does NOT cascade to /members/me or /users/me
    const u1 = await authService.getCurrentUser({ force: true });
    assert.equal(u1.id, '');
    assert.equal(meCalls, 1);
    assert.equal(csrfCalls, 1);
    assert.equal(memberMeCalls, 0);
    assert.equal(userMeCalls, 0);

    // Subsequent 401 calls while unauthenticated must NOT keep hitting /auth/csrf with 401
    apiClient.defaults.adapter = async (config) => {
      const err = new Error('Unauthorized');
      err.response = { status: 401, data: {}, headers: {}, config };
      err.config = config;
      throw err;
    };
    await assert.rejects(() => apiClient.get('/notifications/unread-count'));
    await assert.rejects(() => apiClient.get('/projects'));
    assert.equal(csrfCalls, 1);
  } finally {
    apiClient.defaults.adapter = prevAdapter;
    axiosMod.default.defaults.adapter = prevAxiosAdapter;
  }
});

test('BUG-007 sidebar navigation removes v7_startTransition blocking and deduplicates email verification submit', () => {
  const mainSource = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../main.jsx'), 'utf8');
  assert.equal(mainSource.includes('v7_startTransition'), false);

  const layoutSource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../layouts/DashboardLayout.jsx'),
    'utf8'
  );
  assert.equal(layoutSource.includes('<ErrorBoundary key={location.pathname}>'), true);

  const verifySource = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../modules/auth/pages/VerifyEmailPage.jsx'),
    'utf8'
  );
  assert.equal(verifySource.includes('autoVerifiedTokenRef'), true);
  assert.equal(verifySource.includes('inFlightVerifyTokenRef'), true);
});
