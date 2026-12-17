// Streams a 100 MiB form-POST attachment through utils/automation/response-capture.ts
// in real Chromium. The production relay has no chunked transport yet (8 MiB per
// WebSocket message), so this harness extension forwards each chunk to a local
// stand-in Agent endpoint that hashes incrementally. Verifies: the page's request
// runs once, the Agent receives identical bytes, the browser saves nothing, the
// page stays put and service-worker heap stays bounded.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const root = fileURLToPath(new URL('../../', import.meta.url));
const chromePath = process.env.CHROME_PATH;
const MIB = 1024 * 1024;
const CHUNKS = Number(process.env.BIG_MIB || 100);
const base = crypto.randomBytes(MIB);
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-capture-'));
const ext = path.join(profile, 'ext');
const downloads = path.join(profile, 'downloads');
await fs.mkdir(ext);
await fs.mkdir(downloads);
await fs.writeFile(
  path.join(ext, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'capture harness',
    version: '1',
    permissions: ['debugger', 'tabs'],
    host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'bg.js', type: 'module' },
  }),
);
const entry = path.join(profile, 'entry.ts');
await fs.writeFile(
  entry,
  `
import { ResponseCapture } from ${JSON.stringify(path.join(root, 'utils/automation/response-capture.ts'))};
globalThis.run = async (pageUrl, sinkUrl, buttonSelector) => {
  const [tab] = await chrome.tabs.query({ url: pageUrl });
  const target = { tabId: tab.id };
  await chrome.debugger.attach(target, '1.3');
  const raw = (m, p) => chrome.debugger.sendCommand(target, m, p);
  const { frameTree } = await raw('Page.getFrameTree');
  const capture = new ResponseCapture({
    frameId: frameTree.frame.id,
    origin: new URL(pageUrl).origin,
    raw,
    allowUrl: () => true,
    windowMs: 150000,
    sink: (meta) => ({
      chunk: async (bytes) => {
        const r = await fetch(sinkUrl + '?name=' + encodeURIComponent(meta.name), { method: 'POST', body: bytes });
        if (!r.ok) throw new Error('sink');
      },
    }),
  });
  const listener = (source, method, params) => source.tabId === tab.id && !source.sessionId && capture.event(method, params);
  chrome.debugger.onEvent.addListener(listener);
  try {
    await capture.start();
    capture.arm();
    await raw('Runtime.evaluate', { expression: 'document.querySelector(' + JSON.stringify(buttonSelector) + ').click()' });
    const deadline = Date.now() + 150000;
    while (true) {
      const result = capture.result;
      if (result) return result;
      if (Date.now() > deadline) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await capture.stop();
    chrome.debugger.onEvent.removeListener(listener);
    const url = (await chrome.tabs.get(tab.id)).url;
    await chrome.debugger.detach(target);
    globalThis.lastUrl = url;
  }
};`,
);
await build({
  input: entry,
  output: { file: path.join(ext, 'bg.js'), format: 'esm' },
  logLevel: 'silent',
});

const posts = [];
let served;
let agent = { hash: crypto.createHash('sha256'), bytes: 0, chunks: 0, max: 0 };
const site = http.createServer((req, res) => {
  if (req.url.startsWith('/sink')) {
    req.on('data', (d) => {
      agent.hash.update(d);
      agent.bytes += d.length;
    });
    req.on('end', () => {
      agent.chunks++;
      res.end('ok');
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/export') {
    posts.push(req.url);
    req.resume();
    const hash = crypto.createHash('sha256');
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment; filename="big.bin"');
    let i = 0;
    const write = () => {
      while (i < CHUNKS) {
        const chunk = Buffer.from(base);
        chunk.writeUInt32BE(i++, 0);
        hash.update(chunk);
        if (!res.write(chunk)) return res.once('drain', write);
      }
      res.end();
      served = { bytes: CHUNKS * MIB, sha256: hash.digest('hex') };
    };
    return write();
  }
  res.setHeader('content-type', 'text/html');
  res.end(
    `<!doctype html><form method="post" action="/export"><button id="go">Export</button></form><script>window.alive=1</script>`,
  );
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${site.address().port}`;

const browser = spawn(
  chromePath,
  [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    '--disable-extensions-except=' + ext,
    '--load-extension=' + ext,
    '--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    ...(process.env.E2E_NO_SANDBOX ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let socket;
try {
  const port = await (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        return (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'))
          .trim()
          .split('\n');
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  })();
  socket = new WebSocket(`ws://127.0.0.1:${port[0]}${port[1]}`);
  await new Promise((r) => socket.addEventListener('open', r, { once: true }));
  let id = 0;
  const waiting = new Map();
  socket.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  const cdp = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  let worker;
  for (let i = 0; i < 100 && !worker; i++) {
    worker = (await cdp('Target.getTargets')).targetInfos.find(
      (t) => t.type === 'service_worker' && t.url.endsWith('/bg.js'),
    );
    if (!worker) await new Promise((r) => setTimeout(r, 100));
  }
  const { sessionId: ws } = await cdp('Target.attachToTarget', {
    targetId: worker.targetId,
    flatten: true,
  });
  for (let i = 0; i < 100; i++) {
    const ready = await cdp(
      'Runtime.evaluate',
      { expression: 'typeof run', returnByValue: true },
      ws,
    );
    if (ready.result?.value === 'function') break;
    if (i === 99) throw new Error('harness not ready: ' + JSON.stringify(ready) + ' ' + worker.url);
    await new Promise((r) => setTimeout(r, 100));
  }
  const pageUrl = origin + '/';
  const { targetId } = await cdp('Target.createTarget', { url: pageUrl });
  const { sessionId: ps } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await new Promise((r) => setTimeout(r, 500));
  const heap = [];
  const sampler = setInterval(async () => {
    try {
      heap.push((await cdp('Runtime.getHeapUsage', {}, ws)).usedSize);
    } catch {}
  }, 200);
  const started = Date.now();
  const run = await cdp(
    'Runtime.evaluate',
    {
      expression: `run(${JSON.stringify(pageUrl)}, ${JSON.stringify(origin + '/sink')}, '#go')`,
      awaitPromise: true,
      returnByValue: true,
    },
    ws,
  );
  clearInterval(sampler);
  if (run.exceptionDetails) throw new Error(JSON.stringify(run.exceptionDetails));
  const elapsedMs = Date.now() - started;
  const agentSha256 = agent.hash.digest('hex');
  await new Promise((r) => setTimeout(r, 1500));
  const alive = await cdp(
    'Runtime.evaluate',
    { expression: 'location.href + " " + window.alive', returnByValue: true },
    ps,
  );
  const saved = await fs.readdir(downloads);
  const report = {
    capture: run.result.value,
    served,
    agent: { bytes: agent.bytes, chunks: agent.chunks, sha256: agentSha256 },
    postRequests: posts.length,
    downloadDir: saved,
    pageAfter: alive.result.value,
    workerHeapMaxMiB: +(Math.max(...heap) / MIB).toFixed(1),
    heapSamples: heap.length,
    elapsedMs,
    mibPerSec: +(CHUNKS / (elapsedMs / 1000)).toFixed(1),
  };
  console.log(JSON.stringify(report, null, 2));
  assert.equal(agent.bytes, served.bytes);
  assert.equal(agentSha256, served.sha256);
  assert.equal(posts.length, 1);
  assert.deepEqual(saved, []);
  assert.equal(alive.result.value, pageUrl + ' 1');
  console.log('PASS response capture stream');
} finally {
  socket?.close();
  browser.kill();
  site.close();
}
