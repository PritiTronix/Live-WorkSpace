import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from '../../../../node_modules/esbuild/lib/main.js';

function createFakeElement(tagName) {
  const listeners = new Map();
  const children = [];
  return {
    nodeType: 1,
    tagName: String(tagName).toUpperCase(),
    get ownerDocument() {
      return globalThis.document;
    },
    children,
    childNodes: children,
    get textContent() {
      return children.map(collectText).join('');
    },
    set textContent(v) {
      children.length = 0;
      if (v !== null && v !== undefined && String(v) !== '') {
        const txt = globalThis.document.createTextNode(String(v));
        txt.parentNode = this;
        children.push(txt);
      }
    },
    get options() {
      return children.filter((c) => c.tagName === 'OPTION');
    },
    selected: false,
    defaultSelected: false,
    parentNode: null,
    style: {},
    dataset: {},
    className: '',
    value: '',
    checked: false,
    disabled: false,
    attributes: new Map(),
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    },
    removeAttribute(k) {
      this.attributes.delete(k);
    },
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    appendChild(child) {
      child.parentNode = this;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx === -1) children.push(child);
      else children.splice(idx, 0, child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    focus() {},
    contains(target) {
      return target === this || children.some((c) => c.contains?.(target));
    },
  };
}

function collectText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? '';
  return (node.childNodes || []).map(collectText).join(' ');
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  send() {}
  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

const windowListeners = new Map();
const fakeBody = createFakeElement('body');
const fakeDocElem = createFakeElement('html');
fakeDocElem.appendChild(fakeBody);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.WebSocket = MockWebSocket;
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};
globalThis.window = {
  location: { origin: 'http://localhost:3000', protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' },
  HTMLIFrameElement: class HTMLIFrameElement {},
  HTMLElement: class HTMLElement {},
  HTMLInputElement: class HTMLInputElement {},
  HTMLTextAreaElement: class HTMLTextAreaElement {},
  HTMLSelectElement: class HTMLSelectElement {},
  Node: class Node {},
  addEventListener(type, fn) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn);
  },
  dispatchEvent(ev) {
    for (const fn of [...(windowListeners.get(ev.type) || [])]) fn(ev);
    return true;
  },
};
globalThis.document = {
  nodeType: 9,
  cookie: '',
  body: fakeBody,
  documentElement: fakeDocElem,
  activeElement: fakeBody,
  createElement: (tag) => createFakeElement(tag),
  createElementNS: (_ns, tag) => createFakeElement(tag),
  createTextNode: (text) => ({
    nodeType: 3,
    nodeValue: String(text),
    get textContent() {
      return this.nodeValue;
    },
    set textContent(v) {
      this.nodeValue = String(v);
    },
    parentNode: null,
  }),
  createComment: (text) => ({ nodeType: 8, textContent: String(text), parentNode: null }),
  addEventListener() {},
  removeEventListener() {},
};
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };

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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith('file:') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const candidateRel of [`${specifier}.jsx`, `${specifier}.js`, `${specifier}/index.jsx`, `${specifier}/index.js`]) {
        const candidate = path.resolve(parentDir, candidateRel);
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.includes('/frontend/src/') && (url.endsWith('.jsx') || url.endsWith('.js'))) {
      const filePath = fileURLToPath(url);
      const raw = fs
        .readFileSync(filePath, 'utf8')
        .replaceAll('import.meta.env', '({ VITE_API_BASE_URL: "http://localhost:8000/api/v1", MODE: "test", DEV: false, PROD: true })');
      if (url.endsWith('.jsx')) {
        const transformed = esbuild.transformSync(raw, {
          loader: 'jsx',
          format: 'esm',
          jsx: 'automatic',
          sourcefile: filePath,
        });
        return { format: 'module', source: transformed.code, shortCircuit: true };
      }
      return { format: 'module', source: raw, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');
const { MemoryRouter, Routes, Route, useNavigate } = await import('react-router-dom');
const { AuthContext } = await import('../../../context/AuthContext.jsx');
const { ToastProvider } = await import('../../../context/ToastContext.jsx');
const { apiClient, authService } = await import('../../../services/api.js');
const { disposeAllManagedWebSockets } = await import('../../../utils/wsConnectionManager.js');
const { useClock } = await import('../../../utils/greeting.js');
const { TicketDetailsPage } = await import('./TicketDetailsPage.jsx');

const flushMicrotasks = async (ms = 20) => {
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.resolve();
    await Promise.resolve();
  });
};

function makeTicketFixture(overrides = {}) {
  return {
    id: 'tkt_404',
    ticket_number: 'TKT-404',
    title: 'Investigate gateway latency spike',
    description: 'P95 API latency increased on primary region ingress.',
    severity: 'critical',
    status: 'open',
    ack_status: 'pending',
    assigned_at: '2026-12-16T10:00:00Z',
    created_at: '2026-12-16T09:50:00Z',
    updated_at: '2026-12-16T10:00:00Z',
    version: 1,
    project_id: 'proj_1',
    project: { id: 'proj_1', name: 'Core Platform', organization_id: 'org_1' },
    assignee_id: 'usr_1',
    assignee: { id: 'usr_1', full_name: 'Owner User', display_name: 'Avi', email: 'owner@example.com' },
    reporter: { id: 'usr_2', full_name: 'Reporter User', email: 'reporter@example.com' },
    comments: [],
    attachments: [],
    activities: [],
    handoffs: [],
    sla_summary: {
      state: 'active',
      wall_remaining_seconds: 1800,
      resolution_deadline: '2026-12-16T12:00:00Z',
    },
    ...overrides,
  };
}

test('BUG-002 TicketDetailsPage executes consistent hook counts across loading, loaded, error, empty, and route navigation transitions', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  const originalConsoleError = console.error;
  const mockUser = { id: 'usr_1', full_name: 'Owner User', display_name: 'Avi', role: 'owner', organization_id: 'org_1' };
  authService.setCurrentUserCache(mockUser);

  const consoleErrors = [];
  console.error = (...args) => {
    consoleErrors.push(args.map((a) => String(a)).join(' '));
  };

  let resolveInitialFetch = null;
  apiClient.defaults.adapter = async (config) => {
    const url = config.url || '';
    if (url === '/tickets/tkt_404') {
      const data = await new Promise((resolve) => {
        resolveInitialFetch = resolve;
      });
      return { status: 200, data, headers: {}, config };
    }
    if (url === '/tickets/tkt_missing') {
      const err = new Error('Not Found');
      err.response = { status: 404, data: { detail: 'Ticket not found' } };
      err.config = config;
      throw err;
    }
    if (url === '/tickets/tkt_empty') {
      return { status: 200, data: null, headers: {}, config };
    }
    if (url === '/tickets/tkt_second') {
      return {
        status: 200,
        data: makeTicketFixture({ id: 'tkt_second', ticket_number: 'TKT-405', title: 'Second Ticket Rendered Cleanly' }),
        headers: {},
        config,
      };
    }
    if (url.includes('/members')) {
      return { status: 200, data: { items: [] }, headers: {}, config };
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  let navFn = null;
  function TicketDetailsRouteWrapper() {
    navFn = useNavigate();
    return React.createElement(TicketDetailsPage);
  }

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Initial loading state (early return BEFORE loaded UI)
    await React.act(async () => {
      root.render(
        React.createElement(
          AuthContext.Provider,
          { value: { user: mockUser, isAuthenticated: true, isLoading: false } },
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              MemoryRouter,
              { initialEntries: ['/workspace/tickets/tkt_404'] },
              React.createElement(
                Routes,
                null,
                React.createElement(Route, {
                  path: '/workspace/tickets/:id',
                  element: React.createElement(TicketDetailsRouteWrapper),
                })
              )
            )
          )
        )
      );
    });
    assert.ok(
      collectText(container).includes('Loading ticket specifications...'),
      'Initial loading state should render while fetch is in flight'
    );

    // 2. Loading -> Loaded transition (previously threw "Rendered more hooks than during the previous render")
    assert.ok(resolveInitialFetch, 'Expected initial ticket fetch promise to be pending');
    await React.act(async () => {
      resolveInitialFetch(makeTicketFixture());
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const loadedText = collectText(container);
    assert.ok(loadedText.includes('TKT-404'), 'Loaded ticket number should render');
    assert.ok(loadedText.includes('Investigate gateway latency spike'), 'Loaded ticket title should render');

    // 3. Navigate to a failing ticket ID (error early-return state)
    await React.act(async () => {
      navFn('/workspace/tickets/tkt_missing');
    });
    await flushMicrotasks();
    assert.ok(
      collectText(container).includes('Ticket Not Found'),
      'Error state should render cleanly without hook mismatch'
    );

    // 4. Navigate to an empty payload ticket (triggers defensive catch -> error state)
    await React.act(async () => {
      navFn('/workspace/tickets/tkt_empty');
    });
    await flushMicrotasks();
    assert.ok(
      collectText(container).includes('Ticket Not Found'),
      'Null ticket response should render unavailable state without crashing'
    );

    // 5. Navigate back to a valid ticket ID (recovery transition)
    await React.act(async () => {
      navFn('/workspace/tickets/tkt_second');
    });
    await flushMicrotasks();
    const recoveredText = collectText(container);
    assert.ok(recoveredText.includes('TKT-405'), 'Recovered ticket number should render');
    assert.ok(recoveredText.includes('Second Ticket Rendered Cleanly'), 'Recovered ticket title should render');

    const hookErrors = consoleErrors.filter((msg) => /Rendered more hooks|Rendered fewer hooks|order of Hooks/i.test(msg));
    assert.deepEqual(hookErrors, [], `Expected zero React hook order errors, got: ${hookErrors.join(' | ')}`);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    disposeAllManagedWebSockets();
    apiClient.defaults.adapter = originalAdapter;
    console.error = originalConsoleError;
    fakeBody.children.length = 0;
  }
});

test('BUG-001 useClock immediately updates greeting when display_name changes without modifying full_name', async () => {
  function ClockProbe({ user }) {
    const { greeting } = useClock(user, 'en-US');
    return React.createElement('div', { id: 'clock-greeting' }, greeting);
  }

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(React.createElement(ClockProbe, { user: { full_name: 'Bhavesh Burad', display_name: '' } }));
    });
    assert.ok(collectText(container).endsWith(', Bhavesh'), `Expected first name fallback, got: ${collectText(container)}`);

    await React.act(async () => {
      root.render(React.createElement(ClockProbe, { user: { full_name: 'Bhavesh Burad', display_name: 'Avi Ops' } }));
    });
    assert.ok(collectText(container).endsWith(', Avi Ops'), `Expected updated display_name immediately, got: ${collectText(container)}`);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    fakeBody.children.length = 0;
  }
});

test('PERF TicketDetailsPage skips redundant mount /handoffs and /attachments requests when ticket detail payload already includes them', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  const mockUser = { id: 'usr_1', full_name: 'Owner User', display_name: 'Avi', role: 'owner', organization_id: 'org_1' };
  authService.setCurrentUserCache(mockUser);

  const requestedUrls = [];
  apiClient.defaults.adapter = async (config) => {
    const url = config.url || '';
    requestedUrls.push(url);
    if (url === '/tickets/tkt_404') {
      return {
        status: 200,
        data: makeTicketFixture({
          attachments: [
            {
              id: 'att_1',
              original_name: 'parent_trace.log',
              file_size: 256,
              content_type: 'text/plain',
              uploader_id: 'usr_1',
              created_at: '2026-12-16T10:05:00Z',
            },
          ],
          handoffs: [
            {
              id: 'ho_1',
              ticket_id: 'tkt_404',
              from_user_id: 'usr_2',
              to_user_id: 'usr_1',
              from_user: { id: 'usr_2', full_name: 'Reporter User', role: 'member' },
              to_user: { id: 'usr_1', full_name: 'Owner User', role: 'owner' },
              message: 'Escalating trace',
              kind: 'pass',
              status_before: 'open',
              status_after: 'passed',
              created_at: '2026-12-16T10:02:00Z',
              attachments: [],
            },
          ],
        }),
        headers: {},
        config,
      };
    }
    if (url.includes('/members')) {
      return { status: 200, data: { items: [] }, headers: {}, config };
    }
    return { status: 200, data: [], headers: {}, config };
  };

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          AuthContext.Provider,
          { value: { user: mockUser, isAuthenticated: true, isLoading: false } },
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              MemoryRouter,
              { initialEntries: ['/workspace/tickets/tkt_404'] },
              React.createElement(
                Routes,
                null,
                React.createElement(Route, {
                  path: '/workspace/tickets/:id',
                  element: React.createElement(TicketDetailsPage),
                })
              )
            )
          )
        )
      );
    });
    await flushMicrotasks(40);

    const text = collectText(container);
    assert.ok(text.includes('parent_trace.log'), 'Attachments from parent payload must render without extra /attachments fetch');
    assert.ok(text.includes('Escalating trace'), 'Handoffs from parent payload must render without extra /handoffs fetch');
    assert.equal(
      requestedUrls.filter((u) => u === '/tickets/tkt_404/attachments').length,
      0,
      `Did not expect redundant /attachments mount request, saw: ${requestedUrls.join(', ')}`
    );
    assert.equal(
      requestedUrls.filter((u) => u === '/tickets/tkt_404/handoffs').length,
      0,
      `Did not expect redundant /handoffs mount request, saw: ${requestedUrls.join(', ')}`
    );
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    disposeAllManagedWebSockets();
    apiClient.defaults.adapter = originalAdapter;
    authService.setCurrentUserCache(null);
    fakeBody.children.length = 0;
  }
});
