import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
    if (url.startsWith('file:') && fileURLToPath(url).includes(`${path.sep}frontend${path.sep}src${path.sep}`) && url.endsWith('.js')) {
      const source = fs
        .readFileSync(fileURLToPath(url), 'utf8')
        .replaceAll('import.meta.env', '({ VITE_API_BASE_URL: "http://localhost:8000/api/v1", MODE: "test", DEV: false, PROD: true })');
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

globalThis.BroadcastChannel = class MockBroadcastChannel {
  postMessage() {}
  close() {}
  addEventListener() {}
  removeEventListener() {}
};

globalThis.window = {
  location: { origin: 'http://localhost:3000', protocol: 'http:', hostname: 'localhost', host: 'localhost:3000' },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return true;
  },
};

const { apiClient, authService } = await import('./api.js');
const { ticketsService, clearInFlightTicketGets } = await import('./ticketsService.js');
const { taskService, clearInFlightTaskGets } = await import('../modules/tasks/services/taskService.js');

test('Request coalescing deduplicates identical same-session GETs while isolating across user and workspace switches', async () => {
  const originalAdapter = apiClient.defaults.adapter;
  const originalGetUserSync = authService.getCurrentUserSync;

  let activeUser = { id: 'user_a', organization_id: 'org_1' };
  authService.getCurrentUserSync = () => activeUser;

  let backendCalls = 0;
  let releaseFirst;
  const firstGate = new Promise((res) => {
    releaseFirst = res;
  });

  apiClient.defaults.adapter = async (config) => {
    backendCalls += 1;
    const callIdx = backendCalls;
    if (callIdx === 1) {
      await firstGate;
    }
    return {
      data: { id: 'tkt_shared', callIdx, org: activeUser.organization_id, user: activeUser.id },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    };
  };

  try {
    clearInFlightTicketGets();
    clearInFlightTaskGets();

    // 1. Two concurrent identical calls within SAME user+org share 1 request
    const p1 = ticketsService.getTicket('tkt_shared');
    const p2 = ticketsService.getTicket('tkt_shared');

    // 2. Switching organization/user while p1 is still in-flight MUST NOT reuse p1
    activeUser = { id: 'user_a', organization_id: 'org_2' };
    const pOtherOrg = ticketsService.getTicket('tkt_shared');

    activeUser = { id: 'user_b', organization_id: 'org_2' };
    const pOtherUser = ticketsService.getTicket('tkt_shared');

    releaseFirst();
    const [r1, r2, rOrg2, rUserB] = await Promise.all([p1, p2, pOtherOrg, pOtherUser]);

    assert.equal(r1.callIdx, r2.callIdx);
    assert.notEqual(rOrg2.callIdx, r1.callIdx);
    assert.notEqual(rUserB.callIdx, r1.callIdx);
    assert.notEqual(rUserB.callIdx, rOrg2.callIdx);
    assert.equal(backendCalls, 3);

    // 3. Same isolation holds for taskService.list
    let taskCalls = 0;
    let releaseTaskGate;
    const taskGate = new Promise((res) => {
      releaseTaskGate = res;
    });
    apiClient.defaults.adapter = async (config) => {
      taskCalls += 1;
      const idx = taskCalls;
      if (idx === 1) await taskGate;
      return {
        data: { items: [], total: idx, page: 1, page_size: 25 },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    activeUser = { id: 'user_a', organization_id: 'org_1' };
    const tp1 = taskService.list({ page_size: 100 });
    const tp2 = taskService.list({ page_size: 100 });
    activeUser = { id: 'user_b', organization_id: 'org_1' };
    const tpOther = taskService.list({ page_size: 100 });

    releaseTaskGate();
    const [tr1, tr2, trOther] = await Promise.all([tp1, tp2, tpOther]);
    assert.equal(tr1.total, tr2.total);
    assert.notEqual(trOther.total, tr1.total);
    assert.equal(taskCalls, 2);
  } finally {
    apiClient.defaults.adapter = originalAdapter;
    authService.getCurrentUserSync = originalGetUserSync;
    clearInFlightTicketGets();
    clearInFlightTaskGets();
  }
});
