// #55 acceptance in a disposable real Chrome against the real Remote: an
// Agent-started task operates A (a form) and then C; the user switches to B.
// "Continue" resumes C, a named page resumes A with its unsaved input, and
// neither touches B, reloads, opens a tab or creates a tab group. A reloaded
// or closed page is refused. No real Agent, personal profile or external site.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const chromePath =
  process.env.CHROME_PATH ||
  path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  );
const relayRoot = process.env.RELAY_ROOT || path.resolve(root, '../zylos-browser-remote');
const { start } = await import(pathToFileURL(path.join(relayRoot, 'src/index.js')).href);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-task-page-e2e-'));
process.env.BROWSER_REMOTE_KEY = 'ab'.repeat(32);
const messages = [];
let relay, site, chrome, socket;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(work, tries = 150) {
  let error;
  for (let n = 0; n < tries; n++) {
    try {
      const value = await work();
      if (value) return value;
    } catch (e) {
      error = e;
    }
    await sleep(100);
  }
  throw error || new Error('Condition did not match');
}
const pages = {
  '/A': `<title>Application form</title><h1>Application</h1>
    <input aria-label="Full name" id="name"><input aria-label="Email" id="email"><input aria-label="Phone" id="phone">
    <script>window.__loadId = Math.random()</script>`,
  '/B': `<title>Unrelated news</title><h1>News</h1><input aria-label="Search news" id="q">`,
  '/C': `<title>Search results</title><h1>Results</h1>
    <button id="more" data-count="0" onclick="this.dataset.count=String(Number(this.dataset.count)+1)">Show more</button>`,
};
try {
  site = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>${pages[req.url] || pages['/B']}`);
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const url = (name) => `http://127.0.0.1:${site.address().port}/${name}`;
  relay = await start({
    extPort: 0,
    agentPort: 0,
    onStop: async () => ({ ok: true }),
    onRequest: async (message) => {
      messages.push(message);
      return { ok: true };
    },
  });
  const agentLane = `http://127.0.0.1:${relay.agent.server.address().port}`;
  const post = async (pathname, body) =>
    (
      await fetch(agentLane + pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).json();

  const profile = path.join(tmp, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const extension = path.join(root, '.output/chrome-mv3');
  chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--user-data-dir=' + profile,
      '--remote-debugging-port=0',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const devtools = await eventually(async () => {
    const lines = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'))
      .trim()
      .split('\n');
    return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
  });
  socket = new WebSocket(devtools);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let counter = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)),
      call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result);
  });
  const cdp = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++counter;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  // Newer Chrome builds ship component extensions whose worker is also
  // background.js; pick the one whose manifest is this extension's.
  const workers = await eventually(async () => {
    const list = (await cdp('Target.getTargets')).targetInfos.filter(
      (t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'),
    );
    return list.length ? list : undefined;
  });
  let evaluate;
  for (const worker of workers) {
    const { targetId } = await cdp('Target.createTarget', {
      url: `chrome-extension://${new URL(worker.url).host}/sidepanel.html`,
    });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    await cdp('Runtime.enable', {}, sessionId);
    const run = async (expression) => {
      const result = await cdp(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const ours = await eventually(
      () => run(`chrome.runtime?.getManifest?.().name ? chrome.runtime.getManifest().name : ''`),
      30,
    ).catch(() => '');
    if (/zylos|coco/i.test(ours) || (await run('!!chrome.tabGroups').catch(() => false))) {
      evaluate = run;
      break;
    }
    await cdp('Target.closeTarget', { targetId });
  }
  assert.ok(evaluate, 'extension side panel not found');
  const ask = async (message) => {
    const reply = await evaluate(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };
  const state = () => ask({ type: 'remote-state' });
  await ask({
    type: 'remote-save',
    relayUrl: `ws://127.0.0.1:${relay.ext.server.address().port}/ext`,
    key: 'ab'.repeat(32),
  });
  const { endpointId } = await eventually(async () => {
    const s = await state();
    return s.connected && s.endpointId ? s : undefined;
  });
  await ask({ type: 'remote-agent-start-set-enabled', enabled: true });
  const status = await (await fetch(`${agentLane}/status`)).json();
  assert.ok(status.extensions[endpointId].capabilities.includes('agent-task-page-v1'));

  const conversation = 'e2e:chat-1';
  const startTask = async (payload) => {
    const prompt = `${payload.prompt} ${crypto.randomUUID()}`;
    const result = await post('/task/start', {
      endpoint: endpointId,
      requestId: crypto.randomUUID(),
      ...payload,
      prompt,
    });
    if (!result.ok) return result;
    return eventually(() => messages.find((message) => message.text === prompt));
  };
  const act = async (request, actions) => {
    const result = await post('/decision', {
      endpoint: request.endpointId,
      id: request.request.id,
      decision: { kind: 'actions', actions },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.next, JSON.stringify(result));
    return { endpointId: result.next.endpointId, request: result.next };
  };
  const finish = async (request, text) => {
    const result = await post('/decision', {
      endpoint: request.endpointId,
      id: request.request.id,
      decision: { kind: 'done', text },
    });
    assert.equal(result.finished, true, JSON.stringify(result));
    await eventually(async () => !(await state()).loopActive);
  };
  const ref = (request, text) => {
    const page = request.request.execution.observation.page;
    const line = page.text.split('\n').find((l) => l.includes(JSON.stringify(text)));
    assert.ok(line, `no ref for ${text} in ${page.text}`);
    return line.match(/@[^\s]+/)[0];
  };
  const tabsByPath = async () =>
    Object.fromEntries(
      (await evaluate(`chrome.tabs.query({})`))
        .filter((t) => t.url?.startsWith(url('')))
        .map((t) => [new URL(t.url).pathname, t]),
    );
  const inPage = (tabId, func) =>
    evaluate(
      `chrome.scripting.executeScript({target:{tabId:${tabId}},world:'MAIN',func:${func}}).then(r=>r[0].result)`,
    );

  // Round 1: open A by URL, fill one field, open C and click there, then end.
  let round = await startTask({ prompt: 'Fill the application form', url: url('A'), conversation });
  round = await act(round, [
    { method: 'use-current-tab', params: { contextId: round.request.context.pages[0].contextId } },
  ]);
  round = await act(round, [
    { method: 'fill', params: { ref: ref(round, 'Full name'), text: 'Ada' } },
  ]);
  round = await act(round, [{ method: 'new-tab', params: { url: url('C') } }]);
  round = await act(round, [{ method: 'click', params: { ref: ref(round, 'Show more') } }]);
  await finish(round, 'Filled the name; the rest needs your details');
  let tabs = await tabsByPath();
  const A = tabs['/A'].id,
    C = tabs['/C'].id;
  const loadId = await inPage(A, '()=>window.__loadId');
  assert.equal(typeof loadId, 'number');
  // Unsaved input typed by the user after the first task ended.
  await inPage(A, `()=>{document.querySelector('#phone').value='555-0100';return true}`);
  // The user switches to an unrelated page B.
  const B = (await evaluate(`chrome.tabs.create({url:${JSON.stringify(url('B'))},active:true})`))
    .id;
  await eventually(() => evaluate(`chrome.tabs.get(${B}).then(t=>t.status==='complete')`));
  const baseline = {
    tabs: (await evaluate(`chrome.tabs.query({})`)).length,
    groups: (await evaluate(`chrome.tabGroups.query({})`)).length,
  };
  const unchanged = async () => {
    assert.equal((await evaluate(`chrome.tabs.query({})`)).length, baseline.tabs);
    assert.equal((await evaluate(`chrome.tabGroups.query({})`)).length, baseline.groups);
    const [active] = await evaluate(`chrome.tabs.query({active:true,lastFocusedWindow:true})`);
    assert.equal(active.id, B, 'the user tab B stays in front');
    assert.equal(await inPage(B, `()=>document.querySelector('#q').value`), '');
  };

  // "Continue": the last operated page C, not B.
  round = await startTask({ prompt: 'Continue', target: 'task-page', conversation });
  assert.equal(round.request.context.pages[0].tabId, C);
  round = await act(round, [
    { method: 'use-current-tab', params: { contextId: round.request.context.pages[0].contextId } },
  ]);
  round = await act(round, [{ method: 'click', params: { ref: ref(round, 'Show more') } }]);
  await finish(round, 'Showed more results');
  assert.equal(await inPage(C, `()=>document.querySelector('#more').dataset.count`), '2');
  await unchanged();

  // "Back to the form page": choose A from the recent pages by its title.
  const listed = await post('/task/pages', { endpoint: endpointId, conversation });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(
    listed.pages.map((p) => [p.title, p.state]),
    [
      ['Search results', 'available'],
      ['Application form', 'available'],
    ],
  );
  const form = listed.pages.find((p) => p.title === 'Application form');
  round = await startTask({
    prompt: 'Fill in the remaining two fields',
    target: 'task-page',
    conversation,
    pageRef: form.pageRef,
  });
  assert.equal(round.request.context.pages[0].tabId, A);
  round = await act(round, [
    { method: 'use-current-tab', params: { contextId: round.request.context.pages[0].contextId } },
  ]);
  round = await act(round, [
    { method: 'fill', params: { ref: ref(round, 'Email'), text: 'ada@example.com' } },
  ]);
  await finish(round, 'Filled the email');
  assert.deepEqual(
    await inPage(
      A,
      `()=>[window.__loadId,...['#name','#email','#phone'].map(s=>document.querySelector(s).value)]`,
    ),
    [loadId, 'Ada', 'ada@example.com', '555-0100'],
  );
  await unchanged();

  // Another conversation cannot see or resume these pages.
  assert.deepEqual(
    (await post('/task/pages', { endpoint: endpointId, conversation: 'e2e:chat-2' })).pages,
    [],
  );
  assert.equal(
    (await startTask({ prompt: 'Continue', target: 'task-page', conversation: 'e2e:chat-2' })).code,
    'TASK_START_NO_TASK_PAGE',
  );

  // A reloaded A and a closed C are refused; nothing opens instead.
  await evaluate(`chrome.tabs.reload(${A})`);
  await eventually(async () => (await inPage(A, '()=>window.__loadId')) !== loadId);
  await evaluate(`chrome.tabs.remove(${C})`);
  baseline.tabs -= 1;
  const afterChange = await post('/task/pages', { endpoint: endpointId, conversation });
  assert.deepEqual(
    afterChange.pages.map((p) => [p.title, p.state]),
    [
      ['Application form', 'changed'],
      ['Search results', 'closed'],
    ],
  );
  const refused = await startTask({ prompt: 'Continue', target: 'task-page', conversation });
  assert.equal(refused.code, 'TASK_START_PAGE_CHANGED');
  assert.match(refused.message, /^Task did not start: the previous task page was reloaded/);
  const closed = await startTask({
    prompt: 'Back to the results',
    target: 'task-page',
    conversation,
    pageRef: afterChange.pages[1].pageRef,
  });
  assert.equal(closed.code, 'TASK_START_TAB_CLOSED');
  assert.equal((await state()).loopActive, false);
  await unchanged();
  tabs = await tabsByPath();
  assert.equal(tabs['/C'], undefined);
  console.log(
    'PASS real Chrome: continue resumes C, a named page resumes A with unsaved input, B untouched, no reload/new tab/group; reloaded and closed pages refused',
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGTERM');
    const timer = setTimeout(() => chrome.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  }
  relay?.close();
  site?.close();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
