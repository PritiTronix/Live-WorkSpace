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

function getReactProps(domNode) {
  if (!domNode || typeof domNode !== 'object') return null;
  const key = Object.keys(domNode).find((k) => k.startsWith('__reactProps$'));
  return key ? domNode[key] : null;
}

function findDomNode(root, predicate) {
  if (!root) return null;
  if (predicate(root)) return root;
  for (const child of root.childNodes || []) {
    const match = findDomNode(child, predicate);
    if (match) return match;
  }
  return null;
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
const { TicketsDashboardPage } = await import('./TicketsDashboardPage.jsx');

const flushMicrotasks = async (ms = 20) => {
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.resolve();
    await Promise.resolve();
  });
};

test('BUG-008 TicketsDashboardPage renders empty, search-empty, filtered, populated, and navigated states without ReferenceError', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  const mockUser = { id: 'usr_1', full_name: 'Owner User', role: 'owner', organization_id: 'org_1' };
  authService.setCurrentUserCache(mockUser);

  const sampleTickets = [
    {
      id: 'tkt_1',
      ticket_number: 'TKT-101',
      title: 'Fix payment webhook timeout',
      severity: 'critical',
      status: 'open',
      project_id: 'proj_1',
      project: { id: 'proj_1', name: 'Core Platform' },
      assignee_ids: ['usr_1'],
      assignees: [{ id: 'usr_1', full_name: 'Owner User' }],
    },
  ];

  let datasetMode = 'empty'; // 'empty' | 'populated'
  const observedTicketParams = [];

  apiClient.defaults.adapter = async (config) => {
    const url = config.url || '';
    if (url.includes('/tickets/stats')) {
      return {
        status: 200,
        data: {
          total: datasetMode === 'populated' ? 1 : 0,
          open: datasetMode === 'populated' ? 1 : 0,
          in_progress: 0,
          in_review: 0,
          resolved: 0,
          closed: 0,
          sla_breached: 0,
          ack_pending: 0,
        },
        headers: {},
        config,
      };
    }
    if (url === '/tickets' || url.startsWith('/tickets?')) {
      const p = config.params || {};
      observedTicketParams.push({ ...p });
      if (datasetMode === 'populated' && (!p.search || 'fix payment webhook timeout'.includes(String(p.search).toLowerCase())) && !p.status) {
        return { status: 200, data: { items: sampleTickets }, headers: {}, config };
      }
      return { status: 200, data: { items: [] }, headers: {}, config };
    }
    if (url.includes('/tasks')) {
      return { status: 200, data: { items: [] }, headers: {}, config };
    }
    if (url.includes('/sla')) {
      return { status: 200, data: { alerts: [] }, headers: {}, config };
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  let navFn = null;
  function OtherPage() {
    navFn = useNavigate();
    return React.createElement('div', { id: 'other-route' }, 'Projects Route Placeholder');
  }

  function TicketsRouteWrapper() {
    navFn = useNavigate();
    return React.createElement(TicketsDashboardPage);
  }

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Empty ticket list: must NOT throw ReferenceError: searchQuery / taskIdFilter is not defined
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
              { initialEntries: ['/workspace/tickets'] },
              React.createElement(
                Routes,
                null,
                React.createElement(Route, { path: '/workspace/tickets', element: React.createElement(TicketsRouteWrapper) }),
                React.createElement(Route, { path: '/workspace/projects', element: React.createElement(OtherPage) })
              )
            )
          )
        )
      );
    });
    await flushMicrotasks();

    let renderedText = collectText(container);
    assert.match(renderedText, /No Tickets Created Yet/);

    // Clicking "New Ticket" in empty state must invoke setShowCreateModal(true) without ReferenceError
    const newTicketBtn = findDomNode(
      container,
      (el) => el.tagName === 'BUTTON' && collectText(el).includes('New Ticket')
    );
    assert.ok(newTicketBtn);
    await React.act(async () => {
      getReactProps(newTicketBtn).onClick?.({ preventDefault() {}, stopPropagation() {} });
    });
    await flushMicrotasks();
    // Close modal again cleanly if opened
    assert.ok(collectText(fakeBody).length > 0);

    // 2. Search with no results + click Clear Filters (must call setSearch & setTaskFilter cleanly without ReferenceError)
    const searchInput = findDomNode(
      container,
      (el) =>
        el.tagName === 'INPUT' &&
        String(el.placeholder || el.getAttribute('placeholder') || '').toLowerCase().includes('filter by title')
    );
    assert.ok(searchInput);
    await React.act(async () => {
      getReactProps(searchInput).onChange?.({ target: { value: 'nonexistent-query' } });
    });
    // Allow 300ms search debounce inside useTickets
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flushMicrotasks();

    renderedText = collectText(container);
    assert.match(renderedText, /No Tickets Match Your Search/);

    const clearFiltersBtn = findDomNode(
      container,
      (el) => el.tagName === 'BUTTON' && collectText(el).includes('Clear Filters')
    );
    assert.ok(clearFiltersBtn);
    await React.act(async () => {
      getReactProps(clearFiltersBtn).onClick?.({ preventDefault() {}, stopPropagation() {} });
    });
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await flushMicrotasks();
    assert.match(collectText(container), /No Tickets Created Yet/);

    // 3. Populated ticket list + search + filter + navigate away and back
    datasetMode = 'populated';
    await React.act(async () => {
      navFn('/workspace/projects');
    });
    await flushMicrotasks();
    assert.match(collectText(container), /Projects Route Placeholder/);

    await React.act(async () => {
      navFn('/workspace/tickets');
    });
    await flushMicrotasks();

    renderedText = collectText(container);
    assert.match(renderedText, /TKT-101/);
    assert.match(renderedText, /Fix payment webhook timeout/);

    // Changing status filter triggers filtered request cleanly without crashing
    const statusFilterSelect = findDomNode(
      container,
      (el) => el.tagName === 'SELECT' && collectText(el).includes('Status: All')
    );
    assert.ok(statusFilterSelect);
    await React.act(async () => {
      getReactProps(statusFilterSelect).onChange?.({ target: { value: 'resolved' } });
    });
    await flushMicrotasks();
    assert.match(collectText(container), /No Tickets Match Active Filters/);

    // Verify search parameter was actually sent to /tickets API
    assert.equal(observedTicketParams.some((p) => p.search === 'nonexistent-query'), true);
    assert.equal(observedTicketParams.some((p) => p.status === 'resolved'), true);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    disposeAllManagedWebSockets('test end');
    apiClient.defaults.adapter = originalAdapter;
    authService.setCurrentUserCache(null);
  }
});

test('PERF TicketsDashboardPage assignee=me and service coalescing do not issue duplicate /tickets or /tasks requests', async () => {
  const { taskService } = await import('../../tasks/services/taskService.js');
  const { ticketsService } = await import('../../../services/ticketsService.js');
  const originalAdapter = apiClient.defaults.adapter;
  const mockUser = { id: 'u_1', full_name: 'Owner User', role: 'owner', organization_id: 'org_1' };
  authService.setCurrentUserCache(mockUser);

  const ticketRequests = [];
  let taskListRequests = 0;
  let linkedTicketsRequests = 0;

  apiClient.defaults.adapter = async (config) => {
    const url = config.url || '';
    if (url === '/tickets/stats') {
      return { status: 200, data: { total: 1, open: 1, wip: 0, passed: 0, on_hold: 0, resolved: 0, closed: 0, sla_breached: 0 }, headers: {}, config };
    }
    if (url === '/tickets') {
      ticketRequests.push({ ...(config.params || {}) });
      await new Promise((r) => setTimeout(r, 10));
      return { status: 200, data: [], headers: {}, config };
    }
    if (url === '/tasks') {
      taskListRequests += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { status: 200, data: { items: [], total: 0, page: 1, page_size: 100 }, headers: {}, config };
    }
    if (url === '/tasks/task_99/tickets') {
      linkedTicketsRequests += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { status: 200, data: { items: [{ id: 'tkt_1' }], total: 1 }, headers: {}, config };
    }
    if (url === '/sla/alerts') {
      return { status: 200, data: { alerts: [] }, headers: {}, config };
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Concurrent taskService.list and listLinkedTickets coalesce cleanly into 1 HTTP call each
    const [l1, l2, lt1, lt2, gt1, gt2] = await Promise.all([
      taskService.list({ page_size: 100 }),
      taskService.list({ page_size: 100 }),
      taskService.listLinkedTickets('task_99'),
      taskService.listLinkedTickets('task_99'),
      ticketsService.getTickets({ status: 'open' }),
      ticketsService.getTickets({ status: 'open' }),
    ]);
    assert.equal(taskListRequests, 1, `Concurrent taskService.list should coalesce to 1 call, got ${taskListRequests}`);
    assert.equal(linkedTicketsRequests, 1, `Concurrent listLinkedTickets should coalesce to 1 call, got ${linkedTicketsRequests}`);
    assert.equal(ticketRequests.length, 1, `Concurrent getTickets should coalesce to 1 call, got ${ticketRequests.length}`);
    assert.ok(l1 && l2 && lt1.length === 1 && lt2.length === 1 && Array.isArray(gt1) && Array.isArray(gt2));

    // Reset before page mount
    ticketRequests.length = 0;

    // 2. Mounting TicketsDashboardPage with ?assignee=me must issue only ONE /tickets?assignee=me (no unfiltered GET /tickets, no double fetch)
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
              { initialEntries: ['/workspace/tickets?assignee=me'] },
              React.createElement(
                Routes,
                null,
                React.createElement(Route, {
                  path: '/workspace/tickets',
                  element: React.createElement(TicketsDashboardPage),
                })
              )
            )
          )
        )
      );
    });
    await flushMicrotasks();

    const unfilteredCalls = ticketRequests.filter((p) => p.assignee !== 'me');
    const myAssignedCalls = ticketRequests.filter((p) => p.assignee === 'me');
    assert.equal(unfilteredCalls.length, 0, `Did not expect unfiltered GET /tickets on ?assignee=me mount, saw: ${JSON.stringify(ticketRequests)}`);
    assert.equal(myAssignedCalls.length, 1, `Expected single GET /tickets?assignee=me call on mount, got ${myAssignedCalls.length}`);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    disposeAllManagedWebSockets('test end');
    apiClient.defaults.adapter = originalAdapter;
    authService.setCurrentUserCache(null);
  }
});
