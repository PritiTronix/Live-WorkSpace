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
} = apiMod;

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
