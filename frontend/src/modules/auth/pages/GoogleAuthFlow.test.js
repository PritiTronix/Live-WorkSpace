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
    parentNode: null,
    style: {},
    dataset: {},
    className: '',
    value: '',
    checked: false,
    get disabled() {
      return this.attributes.has('disabled');
    },
    set disabled(v) {
      if (v) this.attributes.set('disabled', '');
      else this.attributes.delete('disabled');
    },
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
    focus() {},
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

const navigatedUrls = [];
const windowListeners = new Map();
const fakeBody = createFakeElement('body');
const fakeDocElem = createFakeElement('html');
fakeDocElem.appendChild(fakeBody);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};
globalThis.window = {
  location: {
    origin: 'http://localhost:5173',
    protocol: 'http:',
    hostname: 'localhost',
    host: 'localhost:5173',
    assign(url) {
      navigatedUrls.push(url);
    },
  },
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
const { MemoryRouter, Routes, Route } = await import('react-router-dom');
const { AuthContext } = await import('../../../context/AuthContext.jsx');
const { ToastProvider } = await import('../../../context/ToastContext.jsx');
const { apiClient, authService } = await import('../../../services/api.js');
const { LoginPage } = await import('./LoginPage.jsx');
const { RegisterPage } = await import('./RegisterPage.jsx');
const { GoogleCallbackPage } = await import('./GoogleCallbackPage.jsx');

const flush = async (ms = 20) => {
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.resolve();
    await Promise.resolve();
  });
};

test('Batch 17 Google Sign-In UI: LoginPage, RegisterPage, cancellation alert, and GoogleCallbackPage linking/onboarding', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  navigatedUrls.length = 0;

  let googleEnabled = true;
  let startRequests = [];
  let linkConfirmPayloads = [];
  let mockUser = { id: 'usr_g_1', email: 'g@example.com', organization_required: true, email_verified: true };

  apiClient.defaults.adapter = async (config) => {
    const url = config.url || '';
    if (url.includes('/auth/providers')) {
      return {
        status: 200,
        data: { google: { enabled: googleEnabled, error_code: googleEnabled ? null : 'google_oauth_unconfigured' } },
        headers: {},
        config,
      };
    }
    if (url.includes('/auth/google/start')) {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      startRequests.push(body);
      return {
        status: 200,
        data: { authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?state=st_${body.intent}` },
        headers: {},
        config,
      };
    }
    if (url.includes('/auth/google/link/confirm')) {
      const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
      linkConfirmPayloads.push(body);
      return {
        status: 200,
        data: {
          token_type: 'cookie',
          csrf_token: 'csrf_linked_17',
          user: mockUser,
        },
        headers: { 'x-csrf-token': 'csrf_linked_17' },
        config,
      };
    }
    return { status: 200, data: {}, headers: {}, config };
  };

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. LoginPage with oauth_error=cancelled displays honest banner & Google button triggers backend OAuth start
    await React.act(async () => {
      root.render(
        React.createElement(
          AuthContext.Provider,
          { value: { user: null, isAuthenticated: false, isLoading: false, refreshUser: async () => mockUser } },
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              MemoryRouter,
              { initialEntries: ['/auth/login?oauth_error=cancelled&redirect=%2Fauth%2Faccept-invitation%3Ftoken%3Dabc'] },
              React.createElement(LoginPage)
            )
          )
        )
      );
    });
    await flush();

    assert.match(collectText(container), /Google sign-in was cancelled/i);

    const googleLoginBtn = findDomNode(
      container,
      (el) => el.tagName === 'BUTTON' && String(el.getAttribute('aria-label') || '').includes('Continue with Google')
    );
    assert.ok(googleLoginBtn);
    await React.act(async () => {
      getReactProps(googleLoginBtn).onClick?.();
    });
    await flush();
    assert.equal(startRequests[0].intent, 'login');
    assert.equal(startRequests[0].redirect, '/auth/accept-invitation?token=abc');
    assert.equal(navigatedUrls[0], 'https://accounts.google.com/o/oauth2/v2/auth?state=st_login');

    // 2. RegisterPage displays disabled/unavailable Google button when backend reports unconfigured
    googleEnabled = false;
    await React.act(async () => {
      root.render(
        React.createElement(
          AuthContext.Provider,
          { value: { user: null, isAuthenticated: false, isLoading: false, refreshUser: async () => mockUser } },
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              MemoryRouter,
              { key: 'register-router', initialEntries: ['/auth/register'] },
              React.createElement(RegisterPage)
            )
          )
        )
      );
    });
    await flush();

    const googleSignupBtn = findDomNode(
      container,
      (el) => el.tagName === 'BUTTON' && String(el.getAttribute('aria-label') || '').includes('Continue with Google')
    );
    assert.ok(googleSignupBtn);
    assert.equal(googleSignupBtn.disabled, true, `aria-label was: ${googleSignupBtn.getAttribute('aria-label')}`);

    // 3. GoogleCallbackPage link_required prompts existing password & redirects to onboarding (never open-redirect)
    let refreshCalls = 0;
    await React.act(async () => {
      root.render(
        React.createElement(
          AuthContext.Provider,
          {
            value: {
              user: null,
              isAuthenticated: false,
              isLoading: false,
              refreshUser: async () => {
                refreshCalls += 1;
                return mockUser;
              },
            },
          },
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              MemoryRouter,
              { initialEntries: ['/auth/google/callback?status=link_required&challenge=ch_1234567890abcdef&email=local%40example.com&redirect=//evil.com'] },
              React.createElement(
                Routes,
                null,
                React.createElement(Route, { path: '/auth/google/callback', element: React.createElement(GoogleCallbackPage) }),
                React.createElement(Route, { path: '/onboarding', element: React.createElement('div', null, 'Onboarding Target') })
              )
            )
          )
        )
      );
    });
    await flush();

    assert.match(collectText(container), /Confirm Account Linking/);
    const pwInput = findDomNode(container, (el) => el.tagName === 'INPUT' && el.getAttribute('id') === 'link-password');
    const linkForm = findDomNode(container, (el) => el.tagName === 'FORM');
    assert.ok(pwInput && linkForm);

    await React.act(async () => {
      getReactProps(pwInput).onChange?.({ target: { value: 'StrongPass123!' } });
    });
    await React.act(async () => {
      getReactProps(linkForm).onSubmit?.({ preventDefault() {} });
    });
    await flush();

    assert.equal(linkConfirmPayloads.length, 1);
    assert.equal(linkConfirmPayloads[0].challenge, 'ch_1234567890abcdef');
    assert.equal(linkConfirmPayloads[0].password, 'StrongPass123!');
    assert.equal(refreshCalls, 1);
    assert.match(collectText(container), /Onboarding Target/);
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    apiClient.defaults.adapter = originalAdapter;
    authService.setCurrentUserCache(null);
  }
});
