import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from '../../../node_modules/esbuild/lib/main.js';

function createFakeElement(tagName) {
  const listeners = new Map();
  const children = [];
  const el = {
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
        txt.parentNode = el;
        children.push(txt);
      }
    },
    parentNode: null,
    style: {},
    dataset: {},
    className: '',
    value: '',
    checked: false,
    disabled: false,
    inert: false,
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
    hasAttribute(k) {
      return this.attributes.has(k);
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
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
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
    focus() {
      globalThis.document.activeElement = el;
    },
    contains(target) {
      return target === el || children.some((c) => c.contains?.(target));
    },
  };
  return el;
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

const windowListeners = new Map();
const documentListeners = new Map();
const fakeBody = createFakeElement('body');
const fakeRoot = createFakeElement('div');
fakeRoot.setAttribute('id', 'root');
const fakeDocElem = createFakeElement('html');
fakeDocElem.appendChild(fakeBody);
fakeBody.appendChild(fakeRoot);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = {
  location: { origin: 'http://localhost:3000', protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' },
  innerHeight: 900,
  HTMLIFrameElement: class HTMLIFrameElement {},
  HTMLElement: class HTMLElement {},
  HTMLInputElement: class HTMLInputElement {},
  HTMLTextAreaElement: class HTMLTextAreaElement {},
  HTMLSelectElement: class HTMLSelectElement {},
  Node: class Node {},
  getComputedStyle: () => ({ overflow: 'visible', paddingRight: '0px' }),
  addEventListener(type, fn, capture) {
    const key = capture ? `${type}:capture` : type;
    if (!windowListeners.has(key)) windowListeners.set(key, new Set());
    windowListeners.get(key).add(fn);
  },
  removeEventListener(type, fn, capture) {
    const key = capture ? `${type}:capture` : type;
    windowListeners.get(key)?.delete(fn);
  },
  dispatchEvent(ev) {
    for (const key of [`${ev.type}:capture`, ev.type]) {
      for (const fn of [...(windowListeners.get(key) || [])]) fn(ev);
    }
    return true;
  },
};

globalThis.document = {
  nodeType: 9,
  cookie: '',
  body: fakeBody,
  documentElement: fakeDocElem,
  activeElement: fakeBody,
  getElementById: (id) => (id === 'root' ? fakeRoot : null),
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
  addEventListener(type, fn) {
    if (!documentListeners.has(type)) documentListeners.set(type, new Set());
    documentListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    documentListeners.get(type)?.delete(fn);
  },
  querySelector: () => null,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '../../../');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith('file:') &&
      !path.extname(specifier)
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      const base = path.resolve(path.dirname(parentPath), specifier);
      for (const ext of ['.jsx', '.js', '/index.jsx', '/index.js']) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (
      url.startsWith('file:') &&
      url.endsWith('.jsx') &&
      fileURLToPath(url).includes(`${path.sep}src${path.sep}`)
    ) {
      const filePath = fileURLToPath(url);
      const source = fs.readFileSync(filePath, 'utf8');
      const { code } = esbuild.transformSync(source, {
        loader: 'jsx',
        format: 'esm',
        jsx: 'automatic',
        sourcefile: filePath,
      });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = (await import('react')).default;
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MandatoryTicketAckModal } = await import('./MandatoryTicketAckModal.jsx');

function flushTick() {
  return new Promise((r) => setTimeout(r, 10));
}

function makePendingItem(overrides = {}) {
  return {
    ticket_id: 'tkt_1',
    ticket_number: 'TKT-101',
    title: 'Production database failover alert',
    description: 'Primary region latency exceeded threshold',
    severity: 'critical',
    status: 'open',
    ack_status: 'pending',
    assignment_kind: 'assign',
    assignment_key: 'tkt_1:u_2:cycle1',
    assigned_by_name: 'Alice Manager',
    assigned_at: new Date().toISOString(),
    project_name: 'Core Platform',
    project_key: 'CORE',
    version: 1,
    ack_limit_minutes: null,
    is_overdue: false,
    ...overrides,
  };
}

test('ENH-001 MandatoryTicketAckModal supports Acknowledge, inline Decline form validation, Back, Escape non-dismissal, and error preservation', async () => {
  const host = createFakeElement('div');
  fakeBody.appendChild(host);
  const root = createRoot(host);

  let ackCount = 0;
  let declinePayloads = [];
  let submitError = null;
  let isSubmitting = false;
  let submittingAction = null;
  let currentItem = makePendingItem();

  const renderModal = async () => {
    await act(async () => {
      root.render(
        React.createElement(MandatoryTicketAckModal, {
          item: currentItem,
          totalPending: 1,
          loadStatus: 'ready',
          isSubmitting,
          submittingAction,
          submitError,
          onAcknowledge: () => {
            ackCount += 1;
          },
          onDecline: (reason) => {
            declinePayloads.push(reason);
          },
          onRevalidate: () => {},
          onRequestLogout: () => {},
        })
      );
      await flushTick();
    });
  };

  await renderModal();

  // 1. Both primary Acknowledge Assignment and secondary Decline Assignment buttons are shown
  const modalEl = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ticket-ack-modal');
  assert.ok(modalEl, 'Mandatory modal should render in portal');
  const ackBtn = findDomNode(modalEl, (n) => n.getAttribute?.('data-testid') === 'mandatory-ack-submit-btn');
  const declineBtn = findDomNode(modalEl, (n) => n.getAttribute?.('data-testid') === 'mandatory-ack-decline-btn');
  assert.ok(ackBtn, 'Acknowledge Assignment button must be visible');
  assert.ok(declineBtn, 'Decline Assignment button must be visible');

  // 2. Escape key does NOT dismiss or invoke actions
  let escPrevented = false;
  await act(async () => {
    globalThis.window.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault() {
        escPrevented = true;
      },
      stopPropagation() {},
    });
    await flushTick();
  });
  assert.equal(escPrevented, true);
  assert.ok(findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ticket-ack-modal'));

  // 3. Backdrop click does NOT dismiss modal
  const backdrop = findDomNode(modalEl, (n) => n.getAttribute?.('aria-hidden') === 'true');
  assert.ok(backdrop);
  let backdropPrevented = false;
  await act(async () => {
    getReactProps(backdrop).onClick({
      preventDefault() {
        backdropPrevented = true;
      },
      stopPropagation() {},
    });
    await flushTick();
  });
  assert.equal(backdropPrevented, true);

  // 4. Clicking Decline Assignment reveals inline form with textarea, counter, Back, Confirm Decline
  await act(async () => {
    getReactProps(declineBtn).onClick();
    await flushTick();
  });
  const formEl = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-form');
  const textarea = findDomNode(formEl, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-reason-input');
  const counter = findDomNode(formEl, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-char-counter');
  const backBtn = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-back-btn');
  const confirmBtn = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-confirm-btn');
  assert.ok(textarea && counter && backBtn && confirmBtn);
  assert.equal(getReactProps(confirmBtn).disabled, true);
  assert.match(collectText(counter), /0\s*\/\s*300/);

  // 5. Short/whitespace-only reason keeps Confirm Decline disabled and shows validation feedback on blur
  await act(async () => {
    getReactProps(textarea).onChange({ target: { value: '  ab ' } });
    await flushTick();
  });
  assert.equal(getReactProps(confirmBtn).disabled, true);
  assert.ok(findDomNode(formEl, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-validation-error'));

  // 6. Back returns cleanly to primary options without dismissing modal or calling handlers
  await act(async () => {
    getReactProps(backBtn).onClick();
    await flushTick();
  });
  assert.equal(findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-form'), null);
  assert.ok(findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ack-submit-btn'));
  assert.equal(ackCount, 0);
  assert.deepEqual(declinePayloads, []);

  // 7. Enter Decline again, submit valid trimmed reason, verify loading + failed submission keeps modal open with error
  const declineBtn2 = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ack-decline-btn');
  await act(async () => {
    getReactProps(declineBtn2).onClick();
    await flushTick();
  });
  const textarea2 = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-reason-input');
  await act(async () => {
    getReactProps(textarea2).onChange({ target: { value: '  Currently overloaded on P0 incident  ' } });
    await flushTick();
  });
  const confirmBtn2 = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-confirm-btn');
  assert.equal(getReactProps(confirmBtn2).disabled, false);

  await act(async () => {
    getReactProps(confirmBtn2).onClick();
    await flushTick();
  });
  assert.deepEqual(declinePayloads, ['Currently overloaded on P0 incident']);

  // Duplicate click while submitting is ignored
  isSubmitting = true;
  submittingAction = 'decline';
  await renderModal();
  const confirmLoadingBtn = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-decline-confirm-btn');
  assert.equal(getReactProps(confirmLoadingBtn).disabled, true);
  assert.match(collectText(confirmLoadingBtn), /Declining/);

  // Server failure keeps modal open and shows error banner
  isSubmitting = false;
  submittingAction = null;
  submitError = 'Version mismatch while declining assignment.';
  await renderModal();
  const errBanner = findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ack-error');
  assert.ok(errBanner);
  assert.match(collectText(errBanner), /Version mismatch/);

  // Switching to null item (only after server confirmation) dismisses modal cleanly
  currentItem = null;
  submitError = null;
  await renderModal();
  assert.equal(findDomNode(fakeBody, (n) => n.getAttribute?.('data-testid') === 'mandatory-ticket-ack-modal'), null);

  await act(async () => {
    root.unmount();
    await flushTick();
  });
  fakeBody.removeChild(host);
});
