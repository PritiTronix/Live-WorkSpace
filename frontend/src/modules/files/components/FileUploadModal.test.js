import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from '../../../../node_modules/esbuild/lib/main.js';

// Minimal DOM & browser globals so real React 18 (react-dom/client) executes hooks, portals, and update-depth checks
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
    focus() {},
    contains(target) {
      return target === this || children.some((c) => c.contains?.(target));
    },
  };
  return el;
}

const windowListeners = new Map();
const fakeBody = createFakeElement('body');
const fakeDocElem = createFakeElement('html');
fakeDocElem.appendChild(fakeBody);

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

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  createComment: (text) => ({ nodeType: 8, textContent: String(text), parentNode: null }),
  addEventListener() {},
  removeEventListener() {},
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith('file:') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of ['.jsx', '.js']) {
        const candidate = path.resolve(parentDir, `${specifier}${ext}`);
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
const { FileUploadModal } = await import('./FileUploadModal.jsx');
const { projectsService } = await import('../../../services/projectsService.js');

const originalGetProjects = projectsService.getProjects;

test.after(() => {
  projectsService.getProjects = originalGetProjects;
});

test('BUG-007 FileUploadModal does not hit Maximum update depth exceeded across closed renders, inline projects, or repeated open/close', async () => {
  let getProjectsCalls = 0;
  projectsService.getProjects = async () => {
    getProjectsCalls += 1;
    return [{ id: 'proj_1', name: 'Workspace Alpha' }];
  };

  let modalRenderCount = 0;
  function TrackedModal(props) {
    modalRenderCount += 1;
    return React.createElement(FileUploadModal, props);
  }

  let triggerParentRender = null;
  function ParentHarness() {
    const [isOpen, setIsOpen] = React.useState(false);
    const [tick, setTick] = React.useState(0);
    const [useInlineProjects, setUseInlineProjects] = React.useState(false);

    triggerParentRender = {
      setOpen: setIsOpen,
      bump: () => setTick((t) => t + 1),
      setInline: setUseInlineProjects,
      getTick: () => tick,
    };

    const modalProps = {
      isOpen,
      onClose: () => setIsOpen(false),
      onFileUploaded: () => {},
    };
    if (useInlineProjects) {
      // Simulate unstable inline array passed by DashboardLayout / ProjectFilesTab
      modalProps.projects = isOpen ? [{ id: 'proj_2', name: 'Inline Beta' }] : [];
    }

    return React.createElement(TrackedModal, modalProps);
  }

  const container = createFakeElement('div');
  fakeBody.appendChild(container);
  const root = createRoot(container);

  // 1. Mount closed with omitted projects (DashboardLayout pattern) + repeated parent re-renders
  await React.act(async () => {
    root.render(React.createElement(ParentHarness));
  });
  const rendersAfterInitialClosedMount = modalRenderCount;
  assert.equal(rendersAfterInitialClosedMount, 1);
  assert.equal(getProjectsCalls, 0);

  for (let i = 0; i < 6; i += 1) {
    await React.act(async () => {
      triggerParentRender.bump();
    });
  }
  // Parent re-renders while modal stays closed must NEVER cause self-triggered loops or API calls
  assert.equal(modalRenderCount, 7);
  assert.equal(getProjectsCalls, 0);

  // 2. Open modal without projects prop: fetches projects ONCE and stabilizes without render loop
  await React.act(async () => {
    triggerParentRender.setOpen(true);
  });
  // Wait microtasks for async getProjects().then(...)
  await React.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(getProjectsCalls, 1);
  const rendersWhileOpen = modalRenderCount;

  // Parent re-renders while open must NOT re-trigger getProjects() or infinite loop
  await React.act(async () => {
    triggerParentRender.bump();
  });
  assert.equal(getProjectsCalls, 1);
  assert.equal(modalRenderCount, rendersWhileOpen + 1);

  // 3. Close and reopen repeatedly, switching to unstable inline projects props
  await React.act(async () => {
    triggerParentRender.setOpen(false);
  });
  assert.equal(getProjectsCalls, 1);

  await React.act(async () => {
    triggerParentRender.setInline(true);
    triggerParentRender.bump();
  });
  assert.equal(getProjectsCalls, 1);

  await React.act(async () => {
    triggerParentRender.setOpen(true);
  });
  // Parent passes non-empty inline projects array -> getProjects not called, and no Maximum update depth exceeded
  assert.equal(getProjectsCalls, 1);
  const openInlineRenders = modalRenderCount;
  for (let i = 0; i < 4; i += 1) {
    await React.act(async () => {
      triggerParentRender.bump();
    });
  }
  assert.equal(modalRenderCount, openInlineRenders + 4);

  await React.act(async () => {
    root.unmount();
  });
});
