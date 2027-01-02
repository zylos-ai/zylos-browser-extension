// Run against a disposable Chrome profile and the actual sibling thin relay.
// No user profile, external websites, live Agent queue, or installed browser state.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const chromePath =
  process.env.CHROME_PATH ||
  path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  );
const require = createRequire(import.meta.url);
const relayRoot = process.env.RELAY_ROOT || path.resolve(root, '../zylos-browser-remote');
process.env.BROWSER_REMOTE_KEY = 'ab'.repeat(32);
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'coco-actions-e2e-'));
process.env.BROWSER_REMOTE_OBS_DIR = path.join(profile, 'observations');
const { start } = require(path.join(relayRoot, 'src/index.js'));
// Relays with chunked uploads (upload-chunks-v1) take large task downloads;
// older relays keep the single-message limit and report DOWNLOAD_TOO_LARGE.
const chunkedRelay = await fs.access(path.join(relayRoot, 'scripts/uploads.js')).then(
  () => true,
  () => false,
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const measurements = [];
const chatMessages = [];
const stopMessages = [];
let browser, relay, socket, site;
async function eventually(work, timeout = 10000) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    try {
      const value = await work();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw last || new Error('Condition did not match');
}
function cdpClient(ws) {
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(String(e.data)),
      p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  });
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => {
        pending.delete(n);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(n, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
}
const copiedNote = `https://example.test/note/${randomUUID()}`;
const networkLinks = [
  `https://example.test/listing/${randomUUID()}`,
  `https://example.test/listing/${randomUUID()}`,
];
const privateNetworkValue = 'fixture-secret-' + randomUUID();
const privateNetworkFields = [
  'accessToken',
  'otpCode',
  'smsCode',
  'verifyCode',
  'sid',
  'session',
  'cvv',
  'cardNumber',
  'pin',
  'sessionKey',
  'auth',
  'signature',
  'authCode',
  'pinCode',
  'securityCode',
  'session_key',
];
const csvFixture = 'product,count\nBlue,42\n';
const pdfFixture = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const xlsxFixture = await fs.readFile(path.join(root, 'tests/e2e/fixtures/sales.xlsx'));
const xlsFixture = await fs.readFile(path.join(root, 'tests/e2e/fixtures/sales.xls'));
const exportRequests = [];
let csvRequests = 0;
// POST exports: the page's own request is the only one; it must not be replayed.
const postRequests = [];
const edgeRequests = [];
const bigBase = (await import('node:crypto')).randomBytes(1024 * 1024);
const BIG_CHUNKS = Number(process.env.BIG_MIB || 100);
const bigServed = {};
const bigFiles = [];
function fixture(url, port) {
  if (url === '/post-export-fixture')
    return `<!doctype html><meta charset="utf-8"><title>POST exports</title>
    <form method="post" action="/post-export"><input type="hidden" name="report" value="q4"><button>POST export</button></form>
    <form method="post" action="/post-export-slow"><button>Slow POST export</button></form>
    <form method="post" action="/post-export-big"><button>Big chunked export</button></form>
    <form method="post" action="/post-export-big?declared=1"><button>Big declared export</button></form>
    <button onclick="fetchExport()">Fetch export</button>
    <button onclick="bigBlobExport()">Big blob export</button>
    <a href="/big-link.bin" download>Big link export</a>
    <button onclick="xhrExport()">XHR data export</button>
    <button onclick="timerExport()">Timer export</button>
    <button onclick="twoExports()">Two exports</button>
    <script>
    window.alive = 1;
    async function bigBlobExport() {
      const response = await fetch('/big-source');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = 'big blob.bin';
      link.click();
    }
    async function fetchExport() {
      const response = await fetch('/fetch-export', { method: 'POST' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await response.blob());
      link.download = 'fetched.csv';
      link.click();
    }
    // XHR POST, then a base64 data: URL on a detached anchor via dispatchEvent.
    function xhrExport() {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/fetch-export');
      xhr.responseType = 'blob';
      xhr.onload = () => {
        const reader = new FileReader();
        reader.onload = () => {
          const link = document.createElement('a');
          link.href = reader.result;
          link.download = 'xhr.csv';
          link.dispatchEvent(new MouseEvent('click'));
        };
        reader.readAsDataURL(xhr.response);
      };
      xhr.send('report=xhr');
    }
    function timerExport() {
      setTimeout(() => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([${JSON.stringify(csvFixture)}], {type:'text/csv'}));
        link.download = 'timer.csv';
        document.body.append(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(link.href);
      }, 1500);
    }
    async function twoExports() {
      const blob = await (await fetch('/fetch-export', { method: 'POST' })).blob();
      for (const name of ['one.csv', 'two.csv']) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = name;
        link.click();
      }
    }
    </script>`;
  // Two origins on one server: 127.0.0.1 (the page) and localhost (other).
  if (url === '/edge-export-fixture')
    return `<!doctype html><meta charset="utf-8"><title>Edge exports</title>
    <style>a, button { display: block; margin-bottom: 5px }</style>
    <form method="post" action="/edge/new-tab" target="_blank"><button>New tab export</button></form>
    <form method="post" action="/edge/page-tab" target="_blank"><button>New tab page</button></form>
    <form method="post" action="/edge/page-tab"><input type="hidden" name="q" value="1"><button formaction="/edge/new-tab" formtarget="_blank">Formtarget export</button></form>
    <button onclick="window.open('/edge/new-tab?popup=1')">Popup export</button>
    <a href="/edge/archive">Redirected archive</a>
    <a href="/edge/archive?link=1" download="archive.csv">Redirected link</a>
    <button onclick="location.href='http://localhost:${port}/edge/other-archive'">Unrelated archive</button>
    <button onclick="void 0">Inert button</button>
    <script>window.alive = 1</script>`;
  if (url === '/export-fixture')
    return `<!doctype html><meta charset="utf-8">
    <style>a { display: block; width: fit-content; margin-bottom: 5px }</style>
    <a href="/sales.csv" download="sales.csv">Download sales</a>
    <a href="/sales.xlsx" download="sales.xlsx">Export workbook</a>
    <a href="/sales.xls">Legacy workbook</a>
    <a href="/export?report=daily" download>Daily export</a>
    <a href="/export?report=international" download>International export</a>
    <a href="/export?report=malformed" download>Invalid attachment</a>
    <a href="/export?report=duplicate" download>Conflicting names</a>
    <a href="/export?report=invalid" download>Malformed encoding</a>
    <a href="/export?report=inline" download>Inline response</a>
    <a href="/export?report=unmarked">Plain navigation</a>
    <a href="/files/manual.pdf">Product manual</a>
    <a href="http://localhost:${port}/sales.csv" download="other.csv">Other origin</a>
    <a href="/billing/sales.csv" download="restricted.csv">Restricted link</a>
    <button onclick="makeExport()">Export sales</button>
    <button onclick="makeExport();makeExport()">Ambiguous</button>
    <script>
    function makeExport() {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([${JSON.stringify(csvFixture)}], {type:'text/csv'}));
      link.download = 'report.csv';
      link.click();
      URL.revokeObjectURL(link.href);
    }
    </script>`;

  if (url.startsWith('/hidden-link-list'))
    return `<!doctype html><meta charset="utf-8"><title>Hidden link list</title>
    <button id="next-page">下一页</button><ul id="records"></ul><p id="page" role="status"></p>
    <script>
    let page = 1;
    async function load() {
      const result = await fetch('/api/hidden-links?page=' + page + '&private=not-in-directory')
        .then(response => response.json());
      const row = document.createElement('li');
      row.textContent = result.records[0].name;
      document.querySelector('#records').replaceChildren(row);
      document.querySelector('#page').textContent = '第 ' + page + ' 页';
      void fetch('/billing/network-fixture');
      void fetch(location.origin.replace('127.0.0.1', 'localhost') + '/api/foreign-fixture');

      document.querySelector('#next-page').disabled = !result.hasMore;
    }
    document.querySelector('#next-page').addEventListener('click', () => { page++; void load(); });
    void load();
    </script>`;
  if (url.startsWith('/copy-note'))
    return `<!doctype html><meta charset="utf-8"><title>Copy note fixture</title>
    <button id="copy-note">复制笔记链接</button>
    <button id="no-copy">不复制</button>
    <p id="status" role="status">就绪</p>
    <script>
    let count = 0;
    document.querySelector('#copy-note').addEventListener('click', async () => {
      count++;
      try {
        await navigator.clipboard.writeText(${JSON.stringify(copiedNote)});
        document.querySelector('#status').textContent = '已复制 ' + count;
      } catch (error) {
        document.querySelector('#status').textContent = '复制失败 ' + error.name;
      }
    });
    </script>`;

  if (url.startsWith('/access-pointer-parent'))
    return `<!doctype html><title>OOPIF pointer parent</title><input id="parent-input">${url.startsWith('/access-pointer-parent-scrolled') ? '<div style="height:4000px"></div>' : ''}<script>window.childClicks=0;addEventListener('message',e=>{if(e.data==='clicked')window.childClicks++;if(e.data?.type==='click-point')window.childClickPoint=e.data.point})</script><iframe style="position:absolute;left:0;top:${url.startsWith('/access-pointer-parent-scrolled') ? 2000 : 100}px;width:500px;height:300px;border:0" src="http://localhost:${port}/billing-pointer-child"></iframe>`;
  if (url.startsWith('/billing-pointer-child'))
    return `<!doctype html><title>OOPIF pointer child</title><button style="position:absolute;left:20px;top:20px;width:200px;height:80px" onclick="parent.postMessage('clicked','*');parent.postMessage({type:'click-point',point:{x:event.clientX,y:event.clientY}},'*')">Restricted child button</button><div style="height:1500px"></div>`;
  if (url.startsWith('/billing-with-restricted-frame'))
    return `<!doctype html><title>Billing frame boundary</title><h1>Permitted parent</h1><iframe title="Restricted child" src="http://localhost:${port}/billing"></iframe>`;
  if (url.startsWith('/lazy-list'))
    return `<!doctype html><meta charset="utf-8"><title>Delayed 200 app list</title>
    <style>body{margin:0;font:16px system-ui}.row{height:70px;margin:0}#loading{height:20px}</style>
    <main id="list"></main><div id="loading" role="status"></div>
    <script>
    let count=0,busy=false;const list=document.querySelector('#list'),status=document.querySelector('#loading');
    function append(){for(let i=0;i<40;i++){count++;const p=document.createElement('p');p.className='row';p.textContent='Lazy App '+String(count).padStart(3,'0')+' Revenue USD '+count*100+' Downloads '+count*1000;list.append(p)}}
    append();addEventListener('scroll',async()=>{if(busy||count>=200||scrollY+innerHeight<document.documentElement.scrollHeight-350)return;
      busy=true;status.textContent='Loading more';list.setAttribute('aria-busy','true');
      await new Promise(r=>setTimeout(r,450));await fetch('/delayed-data?ms=850');append();
      list.removeAttribute('aria-busy');status.textContent=count===200?'End of list':'';busy=false;
    });</script>`;
  if (url.startsWith('/async-controls'))
    return `<!doctype html><title>Asynchronous controls</title>
    <button id="filter" onclick="load(1100,'Filtered results')">Filter</button>
    <button id="slow" onclick="load(6500,'Slow results')">Slow filter</button>
    <button id="forever" onclick="document.querySelector('#result').setAttribute('aria-busy','true')">Keep loading</button>
    <p id="result">Initial results</p><div id="inner" style="height:240px;overflow:auto">${Array.from({ length: 4 }, (_, i) => `<p style="height:80px;margin:0">Nested ${i + 1}</p>`).join('')}</div>
    <script>
    window.filterClicks=0;async function load(ms,text){window.filterClicks++;const r=document.querySelector('#result');r.setAttribute('aria-busy','true');await fetch('/delayed-data?ms='+ms);r.textContent=text;r.removeAttribute('aria-busy')}
    let loaded=false;const panel=document.querySelector('#inner');panel.addEventListener('scroll',async()=>{if(loaded)return;loaded=true;panel.setAttribute('aria-busy','true');await fetch('/delayed-data?ms=950');for(let i=5;i<=8;i++){const p=document.createElement('p');p.style='height:80px;margin:0';p.textContent='Nested '+i;panel.append(p)}panel.removeAttribute('aria-busy')});
    </script>`;
  if (url.startsWith('/observation-list'))
    return `<!doctype html><meta charset="utf-8"><title>200 app observations</title>
    <style>body{margin:0;font:16px system-ui}table{border-collapse:collapse;width:100%}td{height:90px;border-bottom:1px solid #ccc;padding:4px}button{position:fixed;right:30px;top:5px}</style>
    <a hidden id="hidden-apps" href="/observation-list?category=apps">Hidden application tab</a>
    <a id="visible-category" href="/observation-list?category=health">Health category</a>
    <table><thead><tr><th>App</th><th>Revenue</th><th>Downloads</th></tr></thead><tbody>
    ${Array.from({ length: 200 }, (_, i) => `<tr><td>App ${String(i + 1).padStart(3, '0')}</td><td>Revenue USD ${(i + 1) * 100}</td><td>Downloads ${(i + 1) * 1000}</td></tr>`).join('')}</tbody></table>`;
  if (url.startsWith('/observation-containers'))
    return `<!doctype html><title>Clipped observation</title><style>body{margin:0}#inner{height:180px;overflow:auto}iframe{height:130px;width:500px}p{margin:0;height:90px}</style>
    <div id="inner">${Array.from({ length: 40 }, (_, i) => `<p>Inner row ${i + 1}</p>`).join('')}</div>
    <iframe src="http://localhost:${port}/frame"></iframe>
    <div id="shadow"></div><script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<p>Visible shadow content</p>';</script>
    <p style="visibility:hidden">HIDDEN_LAYOUT_TEXT</p><div style="opacity:0"><p>TRANSPARENT_LAYOUT_TEXT</p></div>
    <input type="password" value="PRIVATE_PASSWORD"><input autocomplete="one-time-code" value="PRIVATE_OTP">
    <div style="height:3000px"></div><iframe src="http://localhost:${port}/frame?offscreen=1"></iframe>`;
  if (url.startsWith('/selection-mixed'))
    return `<!doctype html><meta charset="utf-8"><title>Mixed video-page selection</title><section>
    <h1>007初露锋芒格斗场获取拍卖费6万-游戏通关攻略解说</h1>
    <p>681 · 0 · 2026-06-14 10:22:17</p><p>01:45 / 09:14 · 1080P 60帧 · 倍速</p>
    <input hidden value="PRIVATE_HIDDEN_FIELD"><input type="password" value="PRIVATE_PASSWORD">
    <textarea placeholder="发个友善的弹幕见证当下">PRIVATE_TEXTAREA</textarea>
    <div contenteditable>PRIVATE_DRAFT</div><span style="display:none">PRIVATE_HIDDEN_TEXT</span>
    <a href="#">弹幕礼仪</a><p>视频说明结尾</p></section>`;
  if (url.startsWith('/article'))
    return `<!doctype html><title>Read-only article</title><link rel="icon" href="/fixture-icon.svg"><h1>Article heading</h1>
    <button onclick="this.textContent='Action confirmed'">Article action</button>
    <a href="/next">Real source</a><input value="PRIVATE_FIELD"><div contenteditable>PRIVATE_DRAFT</div>
    <p hidden>PRIVATE_HIDDEN</p><p>${'Loaded article sentence. '.repeat(1000)}</p><h2>Article ending</h2>
    <div id="shadow"></div><script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<p>Open shadow article</p>'</script>`;
  if (url.startsWith('/loop'))
    return `<!doctype html><title>Browser loop fixture</title>
    <form action="/next" target="_blank"><input name="q" aria-label="Popup query"></form>
    <form action="/next"><input name="q" aria-label="Same tab query"></form>
    <button onclick="this.textContent='Clicked '+(++window.clicks)">Count click</button>
    <div style="height:5000px">Scroll for more results</div><h2>Bottom results</h2>
    <script>window.clicks=0;addEventListener('scroll',()=>{if(!document.querySelector('#lazy')&&scrollY>100){const e=document.createElement('p');e.id='lazy';e.textContent='Lazy result loaded';document.body.append(e)}})</script>`;
  if (url.startsWith('/media'))
    return `<!doctype html><title>Native media playback fixture</title>
    <video id="player" muted playsinline width="320" height="180"></video>
    <button id="play-toggle" aria-label="Play" title="Play" data-clicks="0">Toggle</button>
    <script>
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
    const ctx=canvas.getContext('2d');let frame=0;
    setInterval(()=>{ctx.fillStyle=frame++%2?'#7856bb':'#37a177';ctx.fillRect(0,0,320,180);ctx.fillStyle='white';ctx.fillText(String(frame),30,30)},50);
    const player=document.querySelector('#player'),toggle=document.querySelector('#play-toggle');
    player.srcObject=canvas.captureStream(20);
    toggle.onclick=async()=>{toggle.dataset.clicks=String(+toggle.dataset.clicks+1);if(player.paused)await player.play();else player.pause()};
    for(const event of ['play','pause'])player.addEventListener(event,()=>{toggle.ariaLabel=toggle.title=player.paused?'Play':'Pause'});
    </script>`;
  if (url.startsWith('/preview'))
    return `<!doctype html><title>Research board · Live preview</title>
    <style>body{margin:0;padding:48px;font:20px system-ui;background:#f6f3fa;color:#2c2033}header{font-size:18px;color:#8064a1}h1{font-size:42px;margin:28px 0 8px}.cards{display:flex;gap:24px;margin-top:36px}.card{padding:28px;background:white;border-radius:20px;flex:1;box-shadow:0 8px 24px #29113608}.bar{height:12px;border-radius:8px;background:#b997eb;margin-top:20px;transform-origin:left;animation:progress 2s infinite alternate ease-in-out}@keyframes progress{from{transform:scaleX(.1)}to{transform:scaleX(1)}}.tag{font-size:14px;color:#826996}</style>
    <header>COCO / WORKSPACE</header><h1>Research board</h1><p>Organizing your browser findings</p>
    <div class="cards"><div class="card"><span class="tag">READING</span><h2>Product overview</h2><p>Reviewing the current page</p><div class="bar"></div></div><div class="card"><span class="tag">COMPARING</span><h2>Key features</h2><p>Collecting useful details</p><div class="bar" style="animation-delay:-1s"></div></div></div>`;
  if (url.startsWith('/far-frame'))
    return `<!doctype html><title>Offscreen iframe</title><input type="password" value="fixture-password" aria-label="Password"><input id="otp" autocomplete="one-time-code" value="987654" aria-label="One-time code"><div style="height:2400px">Top</div><iframe style="width:450px;height:250px" src="http://localhost:${port}/frame"></iframe>`;
  if (url.startsWith('/card-page'))
    return `<!doctype html><title>Card page</title><style>body{margin:0;height:3000px}#field{position:absolute;left:12px;top:12px}#play{position:fixed;left:40px;top:300px;width:200px;height:60px}</style><input id="field" type="password" aria-label="Card password"><button id="play" data-clicks="0" onclick="this.dataset.clicks=String(+this.dataset.clicks+1)">Play video</button><script>window.moveFieldUnder=(x,y)=>{const f=document.querySelector('#field');f.style.left=x+'px';f.style.top=(y+scrollY)+'px';dispatchEvent(new Event('scroll'));dispatchEvent(new Event('resize'))};</script>`;
  if (url.startsWith('/login-host'))
    return `<!doctype html><title>Embedded login</title><h1>Host page</h1><iframe style="width:450px;height:200px" src="http://localhost:${port}/login-frame"></iframe>`;
  if (url.startsWith('/login-frame'))
    return `<!doctype html><title>Login frame</title><input id="frame-password" type="password" aria-label="Frame password">`;
  if (url.startsWith('/nested'))
    return `<!doctype html><title>Nested parent</title><iframe style="width:390px;height:150px" src="http://localhost:${port}/frame"></iframe>`;
  if (url.startsWith('/frame'))
    return `<!doctype html><title>Frame</title><style>body{margin:20px}button,input{margin:10px}</style><button id="frame-button" onclick="this.textContent='Frame clicked'">Frame button</button><input id="frame-input" aria-label="Frame input"><div id="shadow"></div><script>const s=document.querySelector('#shadow').attachShadow({mode:'open'});s.innerHTML='<input id="shadow-input" aria-label="Shadow input"><button id="shadow-button">Shadow button</button>';s.querySelector('button').onclick=()=>s.querySelector('button').textContent='Shadow clicked';</script>`;
  if (url.startsWith('/popup'))
    return '<!doctype html><title>Popup</title><button id="popup-button" onclick="this.textContent=\'Popup clicked\'">Popup action</button>';
  if (url.startsWith('/next'))
    return '<!doctype html><title>Next page</title><h1 id="next">Next page</h1>';
  return `<!doctype html><title>Browser actions fixture</title><style>
body{font:16px sans-serif;margin:20px}button,input,select{margin:5px;padding:8px}#hover-menu{display:none}#hover:hover #hover-menu{display:block}#hover{width:160px;padding:10px;background:#ddd}#panel{height:90px;width:200px;overflow:auto;border:1px solid}#panel div{height:900px}#canvas{position:fixed;left:1100px;top:20px;width:100px;height:60px;background:#eee;z-index:10}#slider{position:fixed;left:1000px;top:100px;width:220px;height:50px;background:#ccc;z-index:10}#drag,#drop{display:inline-block;width:110px;height:50px;background:#ccc;margin:10px}iframe{width:450px;height:160px;display:block;margin-top:10px}
</style>
<button id="click" onclick="this.dataset.count=+(this.dataset.count||0)+1;this.textContent='Clicked '+this.dataset.count">Click</button>
<button id="double" ondblclick="this.textContent='Double clicked'">Double</button>
<button id="right" oncontextmenu="event.preventDefault();this.textContent='Right clicked'">Right</button>
<div id="hover">Hover here<button id="hover-menu">Menu item</button></div>
<input id="input" aria-label="Text input"><input id="check" type="checkbox" aria-label="Checkbox"><select id="select" aria-label="Select"><option value="a">Alpha</option><option value="b">Beta</option></select>
<div id="panel" tabindex="0"><div>Scrollable content</div></div>
<div id="drag" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','fixture')">Drag source</div><div id="drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='Dropped '+event.dataTransfer.getData('text/plain')">Drop target</div>
<div id="slider" onpointerdown="this.setPointerCapture(event.pointerId)" onpointermove="if(event.buttons)this.textContent=String(Math.round(event.clientX))">Slider</div><canvas id="canvas" width="100" height="60" onclick="document.querySelector('#canvas-result').textContent='Canvas clicked'"></canvas><span id="canvas-result"></span>
<button id="dialog" onclick="document.querySelector('#dialog-result').textContent=confirm('Fixture confirm?')?'Accepted':'Dismissed'">Confirm</button><span id="dialog-result"></span>
<button id="prompt" onclick="document.querySelector('#dialog-result').textContent=prompt('Fixture prompt?','default')">Prompt</button>
<button id="schedule" onclick="setTimeout(()=>{let b=document.createElement('button');b.id='late';b.textContent='Ready';document.body.append(b)},300)">Schedule</button>
<button id="delayed-next" onclick="setTimeout(()=>location.href='/next',450)">Delayed navigation</button>
<a id="redirect-next" href="/redirect">Redirect navigation</a>
<button id="same-url-reload" onclick="sessionStorage.setItem('reload-proof','yes');location.reload()">Reload same URL</button>
<button id="frame-only" onclick="document.querySelector('iframe').src='/frame?changed=1'">Frame navigation only</button>
<button id="delayed-blocked" onclick="setTimeout(()=>location.href='/checkout',450)">Blocked destination</button>
<form action="/next"><input id="submit-input" name="q" aria-label="Submit query"></form>
<a id="popup" href="/popup" target="_blank">Open popup</a><a id="next" href="/next">Next</a>
<a id="spa" href="/spa" onclick="event.preventDefault();history.pushState({},'',this.href);this.textContent='SPA opened'">Open SPA</a>
<iframe title="Same origin" src="/frame"></iframe><iframe title="Cross origin" src="http://localhost:${port}/frame"></iframe>
<iframe title="Nested scaled" style="transform:scale(.9);transform-origin:top left;height:200px" src="/nested"></iframe><div id="shadow"></div><div id="closed"></div><script>const closed=document.querySelector('#closed').attachShadow({mode:'closed'});closed.innerHTML='<button>Closed shadow button</button>';closed.querySelector('button').onclick=()=>closed.querySelector('button').textContent='Closed shadow clicked';const r=document.querySelector('#shadow').attachShadow({mode:'open'});r.innerHTML='<input id="root-shadow-input" aria-label="Root shadow input"><button id="root-shadow-button">Root shadow button</button>';r.querySelector('button').onclick=()=>r.querySelector('button').textContent='Root shadow clicked';</script>`;
}
try {
  site = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/post-export')) {
      postRequests.push(req.url);
      req.resume();
      if (req.url === '/post-export') {
        res.setHeader('content-type', 'text/csv');
        res.setHeader('content-disposition', 'attachment; filename="q4 sales.csv"');
        return res.end(csvFixture);
      }
      if (req.url === '/post-export-slow') {
        // A server-side export that finishes later, then redirects to the file.
        setTimeout(() => {
          res.writeHead(303, { location: '/post-export-ready?id=slow' });
          res.end();
        }, 5000);
        return;
      }
    }
    if (
      req.url.startsWith('/post-export-big') ||
      ['/big-source', '/big-link.bin'].includes(req.url)
    ) {
      {
        const declared = req.url.endsWith('declared=1') || req.url === '/big-link.bin';
        const key =
          req.url === '/big-source'
            ? 'blob'
            : req.url === '/big-link.bin'
              ? 'link'
              : declared
                ? 'declared'
                : 'chunked';
        const hash = (0, require('node:crypto').createHash)('sha256');
        res.setHeader('content-type', 'application/octet-stream');
        if (key !== 'blob') res.setHeader('content-disposition', 'attachment; filename="big.bin"');
        if (declared) res.setHeader('content-length', String(BIG_CHUNKS * bigBase.length));
        let i = 0;
        let sent = 0;
        const write = () => {
          while (i < BIG_CHUNKS) {
            const chunk = Buffer.from(bigBase);
            chunk.writeUInt32BE(i++, 0);
            hash.update(chunk);
            sent += chunk.length;
            if (!res.write(chunk)) return res.once('drain', write);
          }
          res.end();
          bigServed[key] = {
            bytes: sent,
            sha256: hash.digest('hex'),
          };
        };
        res.on('close', () => {
          if (i < BIG_CHUNKS) bigServed[key] = { aborted: sent };
        });
        return write();
      }
    }
    if (req.url === '/post-export-ready?id=slow') {
      postRequests.push(req.method + ' ' + req.url);
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', "attachment; filename*=UTF-8''slow%20report.csv");
      return res.end(csvFixture);
    }
    if (req.method === 'POST' && req.url === '/fetch-export') {
      postRequests.push(req.url);
      req.resume();
      res.setHeader('content-type', 'text/csv');
      res.setHeader('content-disposition', 'attachment; filename="fetched.csv"');
      return res.end(csvFixture);
    }
    if (req.url === '/files/manual.pdf') {
      res.setHeader('content-type', 'application/pdf');
      return res.end(pdfFixture);
    }
    if (req.url === '/sales.xls') {
      res.setHeader('content-type', 'application/vnd.ms-excel');
      return res.end(xlsFixture);
    }
    if (req.url.startsWith('/export?report=')) {
      const report = req.url.split('=')[1];
      exportRequests.push([req.method, report]);
      res.setHeader('content-type', 'text/csv');
      const headers = new Map([
        ['daily', 'attachment; filename="daily sales.csv"'],
        ['international', "attachment; filename*=UTF-8''" + encodeURIComponent('订单.csv')],
        ['malformed', 'attachment; filename="../escape.csv"'],
        ['duplicate', 'attachment; filename="first.csv"; filename="second.csv"'],
        ['invalid', "attachment; filename*=UTF-8''broken%E0.csv"],
        ['inline', 'inline; filename="inline.csv"'],
      ]);
      res.setHeader(
        'content-disposition',
        headers.get(report) ?? 'attachment; filename="other.csv"',
      );
      return res.end(csvFixture);
    }
    if (req.url === '/sales.xlsx') {
      res.setHeader(
        'content-type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      return res.end(xlsxFixture);
    }
    if (req.url === '/sales.csv' || req.url === '/billing/sales.csv') {
      csvRequests++;
      res.setHeader('content-type', 'text/csv');
      return res.end(csvFixture);
    }
    if (['/api/foreign-fixture', '/billing/network-fixture'].includes(req.url)) {
      res.setHeader('content-type', 'application/json');
      res.setHeader('access-control-allow-origin', '*');
      return res.end(JSON.stringify({ link: 'excluded-fixture-value' }));
    }
    if (req.url.startsWith('/api/hidden-links')) {
      const index = new URL(req.url, 'http://localhost').searchParams.get('page') === '2' ? 1 : 0;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      return res.end(
        JSON.stringify({
          records: [
            {
              name: ['测试条目甲', '测试条目乙'][index],
              link: networkLinks[index],
              ...Object.fromEntries(
                privateNetworkFields.map((field) => [field, privateNetworkValue]),
              ),
            },
          ],
          hasMore: index === 0,
        }),
      );
    }
    if (req.url.startsWith('/delayed-data')) {
      const ms = Math.min(
        8000,
        Number(new URL(req.url, 'http://localhost').searchParams.get('ms')) || 0,
      );
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end('{"loaded":true}');
      }, ms);
      return;
    }
    if (req.url === '/fixture-icon.svg') {
      res.setHeader('content-type', 'image/svg+xml');
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="7" fill="#168b83"/><path d="M22 9H10v14h12" fill="none" stroke="white" stroke-width="4"/></svg>',
      );
      return;
    }
    if (req.url.startsWith('/edge/')) {
      edgeRequests.push(req.method + ' ' + req.headers.host.split(':')[0] + ' ' + req.url);
      req.resume();
      const attachment = (name) => {
        res.setHeader('content-type', 'text/csv');
        res.setHeader('content-disposition', `attachment; filename="${name}"`);
        res.end(csvFixture);
      };
      // The extension closes the still-blank tab before this response arrives.
      if (req.url.startsWith('/edge/new-tab'))
        return void setTimeout(() => attachment('new tab.csv'), 700);
      if (req.url === '/edge/page-tab') {
        res.setHeader('content-type', 'text/html');
        return res.end('<!doctype html><title>Result page</title><p>Not a file</p>');
      }
      if (req.url.startsWith('/edge/archive')) {
        res.writeHead(302, {
          location: `http://localhost:${site.address().port}/edge/other-archive`,
        });
        return res.end();
      }
      if (req.url === '/edge/other-archive') return attachment('archive.csv');
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/next?actual=redirected' });
      res.end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(fixture(req.url, site.address().port));
  });
  await new Promise((resolve) => site.listen(0, resolve));
  const url = `http://127.0.0.1:${site.address().port}/`;
  relay = await start({
    extPort: 0,
    agentPort: 0,
    monitor: true,
    monitorFile: path.join(profile, 'monitor.json'),
    agentMonitorDir: null,
    activityOptions: { discover: async () => [] },
    onStop: async (event) => {
      stopMessages.push(event);
      await sleep(300);
      return { ok: true }; // Never interrupt the developer's live Agent.
    },
    onRequest: async (message) => {
      chatMessages.push(message);
      if (message.text === 'fixture:fail-delivery')
        return { ok: false, code: 'C4_DELIVERY_FAILED' };
      return { ok: true };
    },
  });
  const rpcUrl = `http://127.0.0.1:${relay.agent.server.address().port}`;
  const relayUrl = `ws://127.0.0.1:${relay.ext.server.address().port}/ext`;
  const extension = path.join(root, '.output/chrome-mv3');
  browser = spawn(
    chromePath,
    [
      // E2E_LANG=zh-CN renders the panel in Chinese for screenshots.
      ...(process.env.E2E_LANG ? [`--lang=${process.env.E2E_LANG}`] : []),
      '--headless=new',
      '--use-mock-keychain',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      '--user-data-dir=' + profile,
      '--remote-debugging-port=0',
      '--window-size=1280,1400',
      '--site-per-process',
      ...(process.env.E2E_NO_SANDBOX ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      // Chrome on Linux takes its UI language from LANGUAGE; --lang alone is not enough.
      env: process.env.E2E_LANG
        ? { ...process.env, LANGUAGE: process.env.E2E_LANG.replace('-', '_') }
        : process.env,
    },
  );
  let stderr = '';
  browser.stderr.on('data', (d) => {
    stderr += d;
  });
  const devtools = await eventually(async () => {
    const value = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'))
      .trim()
      .split('\n');
    return `ws://127.0.0.1:${value[0]}${value[1]}`;
  });
  socket = new WebSocket(devtools);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const cdp = cdpClient(socket);
  const worker = await eventually(async () =>
    (await cdp('Target.getTargets')).targetInfos.find(
      (t) =>
        t.type === 'service_worker' &&
        t.url.startsWith('chrome-extension://') &&
        t.url.endsWith('/background.js'),
    ),
  );
  const extensionId = new URL(worker.url).host;
  const { targetId } = await cdp('Target.createTarget', {
    url: `chrome-extension://${extensionId}/sidepanel.html`,
  });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await eventually(
    async () =>
      (
        await cdp(
          'Runtime.evaluate',
          { expression: '!!globalThis.chrome?.runtime?.sendMessage', returnByValue: true },
          sessionId,
        )
      ).result.value,
  );
  // Use a local relay in a disposable profile without signing into Workspace.
  const configuration = {
    type: 'remote-save',
    relayUrl,
    key: process.env.BROWSER_REMOTE_KEY,
  };
  const configured = await cdp(
    'Runtime.evaluate',
    {
      expression: `chrome.runtime.sendMessage(${JSON.stringify(configuration)})`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  assert.equal(configured.result.value?.ok, true, JSON.stringify(configured.result.value));
  await cdp('Page.reload', {}, sessionId);
  const behavior = await cdp(
    'Runtime.evaluate',
    {
      expression: 'chrome.sidePanel.getPanelBehavior()',
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  assert.equal(
    behavior.result.value.openPanelOnActionClick,
    true,
    'toolbar action opens the sidebar',
  );
  const manifest = JSON.parse(await fs.readFile(path.join(extension, 'manifest.json'), 'utf8'));
  assert.equal(manifest.action.default_popup, undefined);
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');

  await eventually(
    async () =>
      Object.keys((await (await fetch(rpcUrl + '/status')).json()).extensions || {}).length,
  );
  const check = async (name, work) => {
    if (process.env.E2E_FILTER && !name.includes(process.env.E2E_FILTER)) return;
    await work();
    checks.push(name);
    console.log('PASS', name);
  };
  // The test loads sidepanel.html in a tab. Keep it visible like the real side panel
  // while browser commands focus other tabs. Images still come from real Chrome CDP.
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
  const previewPanel = async (expression) => {
    const result = await cdp(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  // Observe calls made by the extension itself; the test driver's separate CDP
  // connection to the disposable worker is not a browser-control attachment.
  const { sessionId: workerSession } = await cdp('Target.attachToTarget', {
    targetId: worker.targetId,
    flatten: true,
  });
  const workerEval = async (expression) => {
    const value = await cdp(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      workerSession,
    );
    if (value.exceptionDetails) throw new Error(JSON.stringify(value.exceptionDetails));
    return value.result.value;
  };
  await workerEval(`globalThis.debuggerCalls = []; for (const name of ['attach','detach','sendCommand']) {
    const original = chrome.debugger[name];
    chrome.debugger[name] = function(...args) { debuggerCalls.push(name === 'sendCommand' ? args[1] : name); return original.apply(chrome.debugger, args); };
  }`);
  const panelState = async () =>
    (await previewPanel("chrome.runtime.sendMessage({type:'remote-state'})")).value;
  await eventually(async () => (await panelState()).connected);
  const askLoop = async (text, tab) => {
    const reply = await previewPanel(
      `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-chat-send', message: { role: 'user', content: [{ type: 'text', text }] }, ...(tab ? { tabId: tab.id, windowId: tab.windowId } : {}) })})`,
    );
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return eventually(() =>
      chatMessages.find((message) => message.text === text && message.request),
    );
  };
  const decision = async (request, value) => {
    const response = await fetch(rpcUrl + '/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: request.endpointId,
        id: request.request.id,
        decision: value,
      }),
    });
    const body = await response.json();
    if (!body.ok)
      throw Object.assign(new Error(`${body.code}: ${body.message}`), { code: body.code });
    if (body.next && !chatMessages.some((message) => message.request?.id === body.next.id))
      chatMessages.push({
        endpointId: body.next.endpointId,
        text: request.text,
        chatId: body.next.taskId,
        request: body.next,
      });
    return { replayed: false, ...body };
  };
  const nextRound = (request) =>
    eventually(
      () =>
        chatMessages.find(
          (message) =>
            message.chatId === request.chatId &&
            message.request?.round === request.request.round + 1,
        ),
      18000,
    );
  const refIn = (request, label) => {
    const line = request.request.execution.observation.page.text
      .split('\n')
      .find((line) => line.includes(JSON.stringify(label)));
    assert.ok(
      line,
      `Missing ref ${label}: ${JSON.stringify(request.request.execution.observation)}`,
    );
    return line.split(' ')[0];
  };
  const finishLoop = async (request, text) => {
    // Exercise the standard channel adapter with a real Chrome extension.
    // When Core is available, also exercise its real sender and isolated SQLite.
    const coreSend =
      process.env.ZYLOS_C4_SEND ||
      path.resolve(root, '../zylos-core/skills/comm-bridge/scripts/c4-send.js');
    const hasCore = await fs.access(coreSend).then(
      () => true,
      () => false,
    );
    const isolatedZylos = path.join(profile, 'zylos');
    const skills = path.join(isolatedZylos, '.claude/skills');
    await fs.mkdir(skills, { recursive: true });
    try {
      await fs.symlink(relayRoot, path.join(skills, 'browser-remote'));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const endpoint = `${relay.ext.connectedIds()[0]}|req:${request.request.id}|status:done`;
    const send = () =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          hasCore
            ? [coreSend, 'browser-remote', endpoint]
            : [path.join(relayRoot, 'scripts/send.js'), endpoint, text],
          {
            env: { ...process.env, BROWSER_REMOTE_AGENT_URL: rpcUrl, ZYLOS_DIR: isolatedZylos },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) return reject(new Error(output));
          try {
            const result = JSON.parse(output.split('\n').find((line) => line.startsWith('{"ok":')));
            assert.equal(result.finished, true);
            assert.equal(result.status, 'done');
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
        child.stdin.end(hasCore ? text : '');
      });
    await send();
    assert.equal((await send()).replayed, true, 'final reply retry reuses the completion receipt');
    await eventually(
      async () =>
        !(await previewPanel("chrome.runtime.sendMessage({type:'remote-state'})")).value.loopActive,
    );
    assert.equal((await panelState()).task, null);
  };
  await check('task spreadsheet downloads', async () => {
    const directory = path.join(profile, 'downloads');
    await fs.mkdir(directory);
    await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    try {
      for (const [mode, label, name, bytes] of [
        ['link', 'Download sales', 'sales.csv', Buffer.from(csvFixture)],
        ['link', 'Export workbook', 'sales.xlsx', xlsxFixture],
        ['link', 'Legacy workbook', 'sales.xls', xlsFixture],
        ['link', 'Daily export', 'daily sales.csv', Buffer.from(csvFixture)],
        ['link', 'International export', '订单.csv', Buffer.from(csvFixture)],
        ['link', 'Invalid attachment'],
        ['link', 'Conflicting names'],
        ['link', 'Malformed encoding'],
        ['link', 'Inline response'],
        ['link', 'Plain navigation'],
        ['link', 'Product manual', 'manual.pdf', pdfFixture],
        ['button', 'Export sales', 'report.csv', Buffer.from(csvFixture)],
        ['link', 'Other origin'],
        ['link', 'Restricted link'],
        ['button', 'Ambiguous'],
      ]) {
        const text = 'Share task spreadsheet via ' + label;
        await eventually(() => previewPanel("!!document.querySelector('#message')"));
        assert.equal(await previewPanel("!!document.querySelector('.task-download input')"), false);
        await previewPanel(`(()=>{
          const input = document.querySelector('#message');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});
          input.dispatchEvent(new Event('input',{bubbles:true}));
        })()`);
        await eventually(() => previewPanel("!document.querySelector('#send').disabled"));
        await previewPanel("document.querySelector('#send').click()");
        let request = await eventually(() =>
          chatMessages.find((message) => message.text === text && message.request),
        );

        const action = async (method, params) => {
          await decision(request, { kind: 'actions', actions: [{ method, params }] });
          request = await nextRound(request);
          return request.request.execution;
        };
        await action('open', { url: url + 'export-fixture' });
        const ref = refIn(request, label);
        const execution = await action('download-file', { ref, mode });
        const receipt = execution.results[0];
        assert.equal(csvRequests, 1);
        if (!name) {
          assert.equal(receipt.status, 'error', label);
          assert.equal(
            receipt.error.code,
            'DOWNLOAD_UNAVAILABLE',
            label + ': ' + JSON.stringify(receipt.error),
          );
          assert.equal(receipt.result, undefined);
          measurements.push({ export: label, refused: receipt.error.code });
          await finishLoop(request, 'Unsupported export');
          continue;
        }
        assert.equal(receipt.status, 'success', label + ': ' + JSON.stringify(receipt.error));
        const file = receipt.result.file;
        assert.equal(file.fileReadRequired, true);
        assert.equal(file.data, undefined);
        assert.equal(file.name, name);
        assert.deepEqual(await fs.readFile(file.path), bytes);
        // Link mode saves the fetched copy; page-built button exports go to the
        // Agent only.
        if (mode === 'link')
          assert.deepEqual(await fs.readFile(path.join(directory, file.name)), bytes);
        else assert.equal((await fs.readdir(directory)).includes(file.name), false);
        const replay = await action('download-file', { ref, mode });
        assert.equal(replay.results[0].error.code, 'DOWNLOAD_DISABLED');
        await finishLoop(request, 'Spreadsheet verified');
        await eventually(async () => !(await fs.stat(file.path).catch(() => null)));
        measurements.push({ export: label, name, matchedBytes: bytes.length, cleaned: true });
      }
      assert.deepEqual(exportRequests, [
        ['GET', 'daily'],
        ['GET', 'international'],
        ['GET', 'malformed'],
        ['GET', 'duplicate'],
        ['GET', 'invalid'],
        ['GET', 'inline'],
      ]);
    } finally {
      await cdp('Browser.setDownloadBehavior', { behavior: 'default' });
    }
  });
  await check('task POST downloads', async () => {
    const directory = path.join(profile, 'post-downloads');
    await fs.mkdir(directory);
    await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    try {
      for (const [label, name, expected] of [
        ['POST export', 'q4 sales.csv', ['/post-export']],
        [
          'Slow POST export',
          'slow report.csv',
          ['/post-export-slow', 'GET /post-export-ready?id=slow'],
        ],
        // Page-built downloads after an await/timer: read in the page, the
        // browser's own download suppressed.
        ['Fetch export', 'fetched.csv', ['/fetch-export']],
        ['XHR data export', 'xhr.csv', ['/fetch-export']],
        ['Timer export', 'timer.csv', []],
        ['Two exports', 'unavailable', ['/fetch-export']],
        ['Big chunked export', null, ['/post-export-big']],
        ['Big declared export', null, ['/post-export-big?declared=1']],
        // Page-built Blob and GET link, streamed in chunks on capable relays.
        ['Big blob export', null, []],
        ['Big link export', null, []],
      ]) {
        const bigKey = label.includes('declared')
          ? 'declared'
          : label.includes('blob')
            ? 'blob'
            : label.includes('link')
              ? 'link'
              : 'chunked';
        const bigName = { blob: 'big blob.bin', link: 'big-link.bin' }[bigKey] ?? 'big.bin';
        const mode = label.includes('link') ? 'link' : 'button';
        postRequests.length = 0;
        const request0 = await askLoop('Share task POST export via ' + label);
        let request = request0;
        const action = async (method, params) => {
          await decision(request, { kind: 'actions', actions: [{ method, params }] });
          request = await nextRound(request);
          return request.request.execution;
        };
        await action('open', { url: url + 'post-export-fixture' });
        const ref = refIn(request, label);
        const heap = [];
        const relayRss = [];
        const sampler = setInterval(async () => {
          relayRss.push(process.memoryUsage().rss);
          try {
            heap.push((await cdp('Runtime.getHeapUsage', {}, workerSession)).usedSize);
          } catch {}
        }, 250);
        const begun = Date.now();
        const execution = await action('download-file', { ref, mode }).finally(() =>
          clearInterval(sampler),
        );
        const elapsedMs = Date.now() - begun;
        const receipt = execution.results[0];
        assert.deepEqual(postRequests, expected, label + ' requests');
        const page = await cdp('Target.getTargets');
        const tab = page.targetInfos.find((t) => t.url.includes('post-export'));
        assert.ok(
          tab,
          label + ': page left the fixture: ' + JSON.stringify(page.targetInfos.map((t) => t.url)),
        );
        assert.equal(tab.url, url + 'post-export-fixture', label + ' page url');
        const files = await fs.readdir(directory);
        const measurement = {
          export: label,
          elapsedMs,
          workerHeapMaxBytes: Math.max(0, ...heap),
          downloadDir: files,
        };
        if (name === 'unavailable') {
          assert.equal(receipt.error?.code, 'DOWNLOAD_UNAVAILABLE', JSON.stringify(receipt));
          measurement.error = receipt.error.code;
          await new Promise((resolve) => setTimeout(resolve, 1000));
          measurement.downloadDir = await fs.readdir(directory);
          files.splice(0, files.length, ...measurement.downloadDir);
        } else if (name) {
          assert.equal(receipt.status, 'success', label + ': ' + JSON.stringify(receipt.error));
          const file = receipt.result.file;
          assert.equal(file.name, name);
          const bytes = await fs.readFile(file.path);
          assert.deepEqual(bytes, Buffer.from(csvFixture));
          measurement.agentSha256 = require('node:crypto')
            .createHash('sha256')
            .update(bytes)
            .digest('hex');
          measurement.serverSha256 = require('node:crypto')
            .createHash('sha256')
            .update(csvFixture)
            .digest('hex');
        } else if (chunkedRelay) {
          // Streamed to Remote in chunks; the Agent gets the verified file.
          assert.equal(receipt.status, 'success', label + ': ' + JSON.stringify(receipt.error));
          const file = receipt.result.file;
          assert.equal(file.name, bigName);
          assert.equal(file.data, undefined);
          assert.equal(file.uploadId, undefined);
          assert.equal(file.fileReadRequired, true);
          const served = await eventually(() => bigServed[bigKey]);
          delete bigServed[bigKey];
          const hash = require('node:crypto').createHash('sha256');
          for await (const part of (await import('node:fs')).createReadStream(file.path))
            hash.update(part);
          measurement.agentFile = path.basename(file.path);
          measurement.agentBytes = (await fs.stat(file.path)).size;
          measurement.agentSha256 = hash.digest('hex');
          measurement.serverBytes = served.bytes;
          measurement.serverSha256 = served.sha256;
          measurement.relayRssMaxBytes = Math.max(0, ...relayRss);
          assert.equal(measurement.agentBytes, served.bytes);
          assert.equal(measurement.agentSha256, served.sha256);
          assert.equal(file.sha256, served.sha256);
          // Link mode also saves the fetched copy for the owner.
          if (mode === 'link') {
            assert.deepEqual(files, [bigName]);
            measurement.savedBytes = (await fs.stat(path.join(directory, bigName))).size;
            assert.equal(measurement.savedBytes, served.bytes);
            files.length = 0;
            await fs.rm(path.join(directory, bigName));
          }
          bigFiles.push(file.path);
        } else {
          assert.equal(receipt.status, 'error', label);
          assert.equal(receipt.error.code, 'DOWNLOAD_TOO_LARGE', JSON.stringify(receipt.error));
          measurement.error = receipt.error.message;
          measurement.served = await eventually(() => bigServed[bigKey]);
          delete bigServed[bigKey];
        }
        // The browser saved nothing: files go to the Agent only.
        assert.deepEqual(files, [], label + ' download dir');
        const calls = await workerEval('debuggerCalls.filter((m) => /^(Fetch|IO)\\./.test(m))');
        measurement.fetchCalls = [...new Set(calls)];
        assert.equal(
          calls.filter((m) => m === 'Fetch.enable').length,
          calls.filter((m) => m === 'Fetch.disable').length,
        );
        await workerEval('debuggerCalls.length = 0');
        measurements.push(measurement);
        console.log(JSON.stringify(measurement));
        await finishLoop(request, 'POST export checked');
        for (const f of files) await fs.rm(path.join(directory, f));
        // The task's files are deleted with the task.
        for (const f of bigFiles.splice(0))
          await eventually(async () => !(await fs.stat(f).catch(() => null)));
      }
    } finally {
      await cdp('Browser.setDownloadBehavior', { behavior: 'default' });
    }
  });
  await check(
    'task download edges: new tab, cross-origin redirect, unrelated origin, early end',
    async () => {
      const directory = path.join(profile, 'edge-downloads');
      await fs.mkdir(directory);
      await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
      const crypto = require('node:crypto');
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      try {
        for (const [label, expected, requests, saved] of [
          // Kept in this tab and captured: no new tab, page unchanged.
          ['New tab export', 'new tab.csv', ['POST 127.0.0.1 /edge/new-tab'], []],
          ['Formtarget export', 'new tab.csv', ['POST 127.0.0.1 /edge/new-tab'], []],
          // Kept in this tab, but the result is a page: stopped, page unchanged.
          ['New tab page', 'DOWNLOAD_NOT_FILE', ['POST 127.0.0.1 /edge/page-tab'], []],
          // window.open is not retargeted: the blank tab is closed.
          // The popup's request may be cancelled before it reaches the server.
          ['Popup export', 'DOWNLOAD_NEW_TAB', null, []],
          [
            'Redirected archive',
            'archive.csv',
            ['GET 127.0.0.1 /edge/archive', 'GET localhost /edge/other-archive'],
            [],
          ],
          [
            'Unrelated archive',
            'DOWNLOAD_UNAVAILABLE',
            ['GET localhost /edge/other-archive'],
            ['archive.csv'],
          ],
          ['Inert button', 'DOWNLOAD_NOT_STARTED', [], []],
          // Link mode fetches one same-origin URL and never follows the redirect.
          ['Redirected link', 'DOWNLOAD_REDIRECTED', ['GET 127.0.0.1 /edge/archive?link=1'], []],
        ]) {
          edgeRequests.length = 0;
          let request = await askLoop('Share task edge export via ' + label);
          const action = async (method, params) => {
            await decision(request, { kind: 'actions', actions: [{ method, params }] });
            request = await nextRound(request);
            return request.request.execution;
          };
          await action('open', { url: url + 'edge-export-fixture' });
          const ref = refIn(request, label);
          const tabsBefore = (await cdp('Target.getTargets')).targetInfos.filter(
            (t) => t.type === 'page',
          );
          const begun = Date.now();
          const execution = await action('download-file', {
            ref,
            mode: label.endsWith('link') ? 'link' : 'button',
          });
          const elapsedMs = Date.now() - begun;
          const receipt = execution.results[0];
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const pages = (await cdp('Target.getTargets')).targetInfos.filter(
            (t) => t.type === 'page',
          );
          const files = await fs.readdir(directory);
          const measurement = {
            export: label,
            elapsedMs,
            requests: [...edgeRequests],
            downloadDir: files,
            tabsBefore: tabsBefore.length,
            tabsAfter: pages.length,
          };
          if (requests) assert.deepEqual(edgeRequests, requests, label + ' requests');
          else
            assert.ok(
              edgeRequests.every((r) => r === 'GET 127.0.0.1 /edge/new-tab?popup=1'),
              label + ' requests',
            );
          assert.equal(
            pages.length,
            tabsBefore.length,
            label + ' tabs: ' + JSON.stringify(pages.map((t) => t.url)),
          );
          assert.ok(
            pages.some((t) => t.url === url + 'edge-export-fixture'),
            label + ' page url',
          );
          if (expected.startsWith('DOWNLOAD_')) {
            assert.equal(receipt.error?.code, expected, label + ': ' + JSON.stringify(receipt));
            measurement.error = receipt.error.code;
          } else {
            assert.equal(receipt.status, 'success', label + ': ' + JSON.stringify(receipt.error));
            const file = receipt.result.file;
            assert.equal(file.name, expected);
            const bytes = await fs.readFile(file.path);
            assert.deepEqual(bytes, Buffer.from(csvFixture));
            Object.assign(measurement, {
              file: file.name,
              bytes: bytes.length,
              sha256: sha(bytes),
              serverSha256: sha(Buffer.from(csvFixture)),
            });
          }
          if (label === 'Inert button') assert.ok(elapsedMs < 15000, 'early end: ' + elapsedMs);
          if (label === 'Popup export') assert.ok(elapsedMs < 15000, 'new tab end: ' + elapsedMs);
          // The page was not replaced (same document, script state intact).
          {
            const page = pages.find((t) => t.url === url + 'edge-export-fixture');
            const { sessionId: pageSession } = await cdp('Target.attachToTarget', {
              targetId: page.targetId,
              flatten: true,
            });
            const alive = await cdp(
              'Runtime.evaluate',
              { expression: 'window.alive === 1', returnByValue: true },
              pageSession,
            );
            await cdp('Target.detachFromTarget', { sessionId: pageSession });
            measurement.pageAlive = alive.result.value;
            assert.equal(measurement.pageAlive, true, label + ' page kept');
          }
          assert.deepEqual(files, saved, label + ' download dir');
          measurements.push(measurement);
          console.log(JSON.stringify(measurement));
          await finishLoop(request, 'Edge export checked');
          for (const f of files) await fs.rm(path.join(directory, f));
        }
      } finally {
        await cdp('Browser.setDownloadBehavior', { behavior: 'default' });
      }
    },
  );
  await check('network observation finds links hidden in paginated JSON', async () => {
    let request = await askLoop('Find every link in the paginated list by observing its requests.');
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    const extracted = (execution, method) => {
      const result = execution.results.find((item) => item.method === method);
      assert.equal(result?.status, 'success', JSON.stringify(result));
      return result.result;
    };
    const setting = async (enabled) =>
      previewPanel(
        `chrome.runtime.sendMessage(${JSON.stringify({
          type: 'remote-network-set-enabled',
          enabled,
        })})`,
      );
    assert.equal((await panelState()).networkObservationEnabled, false);
    await action('open', { url: url + 'hidden-link-list' });
    const disabled = await action('network-start');
    assert.equal(disabled.results[0].error.code, 'NETWORK_DISABLED');
    assert.equal((await setting(true)).ok, true);
    assert.equal((await panelState()).networkObservationEnabled, true);

    const starting = extracted(await action('network-start'), 'network-start');
    assert.equal(starting.observing, true);
    assert.equal((await panelState()).networkObservation.origin, new URL(url).origin);
    assert.deepEqual(extracted(await action('network-requests'), 'network-requests').requests, []);

    const reloaded = await action('reload');
    assert.match(reloaded.observation.page.text, /测试条目甲/);
    assert.ok(!JSON.stringify(reloaded).includes(networkLinks[0]));
    const eligible = extracted(await action('network-requests'), 'network-requests');
    assert.deepEqual(
      eligible.requests.map((request) => request.path),
      ['/api/hidden-links'],
    );
    const search = { path: '/api/hidden-links', contains: '测试条目甲' };
    const directory = extracted(await action('network-requests', search), 'network-requests');
    assert.equal(directory.requests.length, 1, JSON.stringify(directory));
    assert.equal(directory.requests[0].path, '/api/hidden-links');
    assert.ok(!JSON.stringify(directory).includes('not-in-directory'));
    const firstId = directory.requests[0].id;
    const paths = extracted(await action('network-read', { id: firstId }), 'network-read');
    assert.ok(paths.fields.includes('/records/*/link'), JSON.stringify(paths));
    assert.ok(!paths.fields.some((path) => privateNetworkFields.includes(path.split('/').at(-1))));
    const fields = ['name', '/records/*/link', 'hasMore'];
    const first = extracted(await action('network-read', { id: firstId, fields }), 'network-read');
    assert.ok(first.values.some(({ value }) => value === networkLinks[0]));
    assert.ok(first.values.some(({ value }) => value === true));
    assert.ok(!JSON.stringify(first).includes(privateNetworkValue));
    assert.equal(first.nextOffset, null);
    for (const requested of [privateNetworkFields.slice(0, 12), privateNetworkFields.slice(12)]) {
      const redacted = extracted(
        await action('network-read', { id: firstId, fields: requested }),
        'network-read',
      );
      assert.deepEqual(redacted.values, []);
    }

    await action('click', { ref: refIn(request, '下一页') });
    const secondDirectory = extracted(
      await action('network-requests', {
        path: '/api/hidden-links',
        contains: '测试条目乙',
      }),
      'network-requests',
    );
    assert.equal(secondDirectory.requests.length, 1);
    const secondId = secondDirectory.requests[0].id;
    assert.notEqual(secondId, firstId);
    const second = extracted(
      await action('network-read', { id: secondId, fields }),
      'network-read',
    );
    assert.ok(second.values.some(({ value }) => value === networkLinks[1]));
    assert.ok(second.values.some(({ value }) => value === false));

    const stopped = await previewPanel("chrome.runtime.sendMessage({type:'remote-network-stop'})");
    assert.equal(stopped.ok, true);
    assert.equal((await panelState()).networkObservation, undefined);
    const afterStop = await action('network-read', { id: secondId, fields });
    assert.equal(afterStop.results[0].error.code, 'NETWORK_INACTIVE');
    extracted(await action('network-start'), 'network-start');
    assert.equal((await setting(false)).ok, true);
    assert.equal((await panelState()).networkObservation, undefined);
    assert.equal((await action('network-requests')).results[0].error.code, 'NETWORK_INACTIVE');
    const links = [first, second].flatMap((result) =>
      result.values.filter(({ path }) => path.endsWith('/link')).map(({ value }) => value),
    );
    assert.deepEqual(links, networkLinks);
    await finishLoop(request, links.join('\n'));
  });
  await check('click and copy returns the current page write through the Agent relay', async () => {
    let request = await askLoop('Open the note fixture and retrieve the copied note link.');
    const action = async (method, params) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };

    const opened = await action('open', { url: url + 'copy-note' });
    assert.ok(!JSON.stringify(opened).includes(copiedNote), 'the URL is not visible in the page');
    const copyRef = refIn(request, '复制笔记链接');
    const copied = await action('click-and-copy', { ref: copyRef });
    assert.deepEqual(copied.results[0], {
      method: 'click-and-copy',
      status: 'success',
      result: { done: true, copiedText: copiedNote },
    });
    assert.match(copied.observation.page.text, /已复制 1/);
    const noCopyRef = refIn(request, '不复制');
    const missed = await action('click-and-copy', { ref: noCopyRef });
    assert.deepEqual(missed.results[0].result, { done: true, copiedText: null });
    assert.ok(!JSON.stringify(missed).includes(copiedNote), 'the prior value cannot leak');
    await finishLoop(request, `Copied note: ${copied.results[0].result.copiedText}`);
    const readOnlyGrant = {
      type: 'remote-site-access-grant',
      origin: new URL(url).origin,
      mode: 'read-only',
      durationMinutes: null,
    };
    assert.equal(
      (await previewPanel(`chrome.runtime.sendMessage(${JSON.stringify(readOnlyGrant)})`)).ok,
      true,
    );
    request = await askLoop('Try copying from the read-only note fixture.');
    const readOnlyPage = await action('open', { url: url + 'copy-note' });
    assert.equal(readOnlyPage.failed, false);
    const denied = await action('click-and-copy', {
      ref: refIn(request, '复制笔记链接'),
    });
    assert.equal(denied.results[0].error.code, 'SITE_READ_ONLY');
    assert.match(denied.observation.page.text, /就绪/);
    await finishLoop(request, 'Copy was blocked because the site is read-only.');
    const grant = (await panelState()).siteAccess.grants.find(
      (entry) => entry.origin === readOnlyGrant.origin,
    );
    assert.equal(
      (
        await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-revoke', id: grant.id })})`,
        )
      ).ok,
      true,
    );
  });
  await check(
    'current site access: short- and long-term shortcuts, policy suggestions and tab switch',
    async () => {
      const billing = url + 'billing';
      const other = url.replace('127.0.0.1', 'localhost');
      const makeTab = (address) =>
        previewPanel(`chrome.tabs.create({ url: ${JSON.stringify(address)}, active: true })`);
      const origin = (address) => new URL(address).origin;
      const section = '.current-site-access';
      const access = () =>
        previewPanel(`document.querySelector('${section} [role="status"]')?.textContent`);
      const waitOrigin = (value) =>
        eventually(() =>
          previewPanel(
            `document.querySelector('${section}-origin')?.textContent === ${JSON.stringify(value)}`,
          ),
        );
      const panelClick = (selector) =>
        previewPanel(`document.querySelector(${JSON.stringify(selector)}).click()`);
      const request = (message) =>
        previewPanel(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
      const grantFor = async () =>
        (await panelState()).siteAccess.grants.find((rule) => rule.origin === origin(billing));
      const saveMode = async (mode, currentDuration) => {
        if (currentDuration !== undefined)
          await eventually(() =>
            previewPanel(`document.querySelector('${section}')?.dataset.restricted === 'false'`),
          );
        await panelClick(section + '-summary button');
        const durationSelector = section + '-form select';
        if (currentDuration !== undefined)
          assert.equal(
            await eventually(() =>
              previewPanel(`document.querySelectorAll('${durationSelector}')[1]?.value`),
            ),
            currentDuration,
          );
        await previewPanel(`(() => {
        const select = document.querySelector('${section}-form select');
        select.value = ${JSON.stringify(mode)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
        if (mode === 'denied')
          await eventually(() =>
            previewPanel(`document.querySelectorAll('${durationSelector}').length === 1`),
          );
        await panelClick(section + '-form button[type=submit]');
        await eventually(async () => {
          const grant = await grantFor();
          return grant?.mode === mode && (mode !== 'denied' || grant.expiresAt === null);
        });
        await eventually(
          async () => !(await previewPanel(`!!document.querySelector('${section}-form')`)),
        );
      };
      const billingTab = await makeTab(billing);
      let otherTab;
      try {
        await waitOrigin(origin(billing));
        const blocked = await access();
        assert.ok(blocked);
        const expected = await eventually(async () => {
          const current = await request({
            type: 'remote-current-site',
            windowId: billingTab.windowId,
          });
          return (
            current.value?.target.tabId === billingTab.id &&
            current.value.mode === 'denied' &&
            current
          );
        });
        await panelClick(section + '-summary button');
        await eventually(() =>
          previewPanel(
            `document.querySelector('${section}-form button[type="submit"]')?.disabled === false`,
          ),
        );
        assert.equal(await grantFor(), undefined);
        await panelClick(section + '-summary button');
        const deniedTask = await askLoop('Read this blocked billing page', billingTab);
        await eventually(
          async () =>
            (await panelState()).siteAccessSuggestion?.target.documentId ===
            expected.value.target.documentId,
        );
        await eventually(() => previewPanel(`!!document.querySelector('${section}-hint')`));
        await decision(deniedTask, {
          kind: 'blocked',
          text: 'Choose read-only access from the sidebar.',
        });
        await eventually(async () => !(await panelState()).chatBusy);
        assert.equal(await grantFor(), undefined);

        const clickQuickGrant = async (position, mode, durationMinutes) => {
          const selector = section + `-quick button:nth-child(${position})`;
          await eventually(() =>
            previewPanel(`document.querySelector(${JSON.stringify(selector)})?.disabled === false`),
          );
          await panelClick(selector);
          const grant = await eventually(async () => {
            const rule = await grantFor();
            return rule?.mode === mode && rule;
          });
          const expectedExpiry =
            durationMinutes === null ? null : grant.createdAt + durationMinutes * 60_000;
          assert.equal(grant.expiresAt, expectedExpiry);
        };
        assert.equal(
          await previewPanel(`document.querySelectorAll('${section}-quick button').length`),
          4,
        );
        await clickQuickGrant(2, 'read-only', null);
        await saveMode('denied', 'permanent');
        await clickQuickGrant(3, 'interactive', 1440);
        const temporaryGrant = await grantFor();
        const siteSetting = await request({
          type: 'remote-current-site',
          windowId: billingTab.windowId,
        });
        assert.equal(siteSetting.value.expiresAt, temporaryGrant.expiresAt);
        await panelClick(section + '-summary button');
        await eventually(() =>
          previewPanel(`document.querySelector('${section}-form button[type="submit"]')?.disabled`),
        );
        await panelClick(section + '-summary button');
        assert.equal((await grantFor()).expiresAt, temporaryGrant.expiresAt);
        await saveMode('denied', '1440');

        const beforeReadGrant = chatMessages.length;
        await clickQuickGrant(1, 'read-only', 1440);
        await eventually(async () => (await access()) !== blocked);
        assert.equal(chatMessages.length, beforeReadGrant, 'saving rules does not replay a task');

        const textOnly = await askLoop('Explain the permissions for this page', billingTab);
        await decision(textOnly, {
          kind: 'done',
          text: 'Click here to allow this site permanently.',
        });
        await eventually(async () => !(await panelState()).chatBusy);
        assert.equal((await panelState()).siteAccessSuggestion, undefined);
        assert.equal(await previewPanel(`!!document.querySelector('${section}-quick')`), false);

        let editTask = await askLoop('Click in this read-only billing page', billingTab);
        const [context] = editTask.request.context.pages;
        await decision(editTask, {
          kind: 'actions',
          actions: [{ method: 'use-current-tab', params: { contextId: context.contextId } }],
        });
        editTask = await nextRound(editTask);
        assert.equal(editTask.request.execution.failed, false);
        await decision(editTask, {
          kind: 'actions',
          actions: [{ method: 'click', params: { x: 100, y: 100 } }],
        });
        editTask = await nextRound(editTask);
        assert.ok(
          editTask.request.execution.results.some(
            (result) => result.error?.code === 'SITE_READ_ONLY',
          ),
        );
        await eventually(
          async () => (await panelState()).siteAccessSuggestion?.mode === 'interactive',
        );
        await eventually(() =>
          previewPanel(`document.querySelectorAll('${section}-quick button').length === 2`),
        );
        await decision(editTask, {
          kind: 'blocked',
          text: 'This task requires permission to interact.',
        });
        await eventually(async () => !(await panelState()).chatBusy);
        assert.equal((await grantFor()).mode, 'read-only');
        const beforeActionGrant = chatMessages.length;
        await clickQuickGrant(2, 'interactive', null);
        assert.equal(chatMessages.length, beforeActionGrant, 'saving rules does not replay a task');

        await saveMode('denied', 'permanent');
        await eventually(async () => (await access()) === blocked);
        const { grants } = (await panelState()).siteAccess;
        assert.equal(grants.filter((rule) => rule.origin === origin(billing)).length, 1);

        await panelClick(section + '-summary button');
        otherTab = await makeTab(other);
        await eventually(async () => {
          const current = await request({
            type: 'remote-current-site',
            windowId: otherTab.windowId,
          });
          return (
            current.value?.target.origin === origin(other) && current.value?.mode === 'interactive'
          );
        });
        await eventually(() => previewPanel(`!document.querySelector('${section}')`));
        assert.equal(await previewPanel(`!!document.querySelector('${section}-form')`), false);
        const stale = await request({
          type: 'remote-current-site-grant',
          target: expected.value.target,
          mode: 'interactive',
          durationMinutes: 1440,
        });
        assert.equal(stale.ok, false);
        assert.equal((await grantFor()).mode, 'denied');
        assert.equal(
          (await request({ type: 'remote-current-site', windowId: otherTab.windowId })).value.mode,
          'interactive',
        );
      } finally {
        const grant = await grantFor();
        if (grant) await request({ type: 'remote-site-access-revoke', id: grant.id });
        await previewPanel(
          `chrome.tabs.remove(${JSON.stringify([billingTab.id, otherTab?.id].filter(Boolean))})`,
        );
      }
    },
  );
  await check(
    'site access: panel grants read-only and interactive access, audits and revokes',
    async () => {
      if (['en', 'zh-CN'].includes(process.env.E2E_LOCALE)) {
        await workerEval(
          `chrome.storage.local.set({uiLanguage:${JSON.stringify(process.env.E2E_LOCALE)}})`,
        );
        await eventually(() =>
          previewPanel(
            `document.documentElement.lang === ${JSON.stringify(process.env.E2E_LOCALE)}`,
          ),
        );
      }
      const origin = new URL(url).origin;
      const billing = url + 'billing';
      let request = await askLoop('Site access: default blocked');
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        return request.request.execution;
      };
      const denied = await action('open', { url: billing });
      assert.equal(denied.failed, true);
      assert.ok(denied.results.some((result) => result.error?.code === 'BLOCKED_URL'));
      await decision(request, { kind: 'done', text: 'Default restriction verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      await previewPanel("document.querySelector('.settings-button').click()");
      await eventually(() => previewPanel("!!document.querySelector('.site-access-link')"));
      await previewPanel("document.querySelector('.site-access-link').click()");
      await eventually(() => previewPanel("!!document.querySelector('#site-access-origin')"));
      assert.equal(await previewPanel("document.querySelector('.site-access-add').open"), false);
      await previewPanel("document.querySelector('.site-access-add summary').click()");
      assert.equal(await previewPanel("document.querySelector('.site-access-add').open"), true);
      await cdp(
        'Runtime.evaluate',
        { expression: "document.querySelector('#site-access-origin').focus()" },
        sessionId,
      );
      await cdp('Input.insertText', { text: origin }, sessionId);
      await previewPanel("document.querySelector('.site-access-settings form').requestSubmit()");
      await eventually(async () => (await panelState()).siteAccess?.grants.length === 1);
      const grant = (await panelState()).siteAccess.grants[0];
      assert.equal(grant.origin, origin);
      assert.equal(grant.mode, 'read-only');
      assert.equal(grant.expiresAt - grant.createdAt, 86400_000);
      assert.deepEqual(
        await previewPanel(
          "[...document.querySelector('#site-access-duration').options].map(o=>o.value)",
        ),
        ['1', '7', '30', 'permanent'],
      );
      assert.equal(await previewPanel("document.querySelector('.site-access-list').open"), false);
      await previewPanel("document.querySelector('.site-access-add summary').click()");
      assert.equal(await previewPanel("document.querySelector('.site-access-add').open"), false);
      for (const width of [320, 500]) {
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width, height: 1000, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        await previewPanel(
          "document.querySelector('.site-access-settings').scrollIntoView({block:'start'})",
        );
        const layout = await previewPanel(`(() => {
        const section = document.querySelector('.site-access-settings');
        return {overflow: document.documentElement.scrollWidth > innerWidth || section.scrollWidth > section.clientWidth,
          fits: [...section.querySelectorAll('input,select,button')].every(el => { const r=el.getBoundingClientRect(); return r.left>=0 && r.right<=innerWidth; })};
      })()`);
        assert.equal(layout.overflow, false, JSON.stringify(layout));
        assert.equal(layout.fits, true, JSON.stringify(layout));
        if (process.env.E2E_SCREENSHOT_DIR) {
          await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
          const shot = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
          await fs.writeFile(
            path.join(process.env.E2E_SCREENSHOT_DIR, `site-access-${width}.png`),
            Buffer.from(shot.data, 'base64'),
          );
        }
        await previewPanel("document.querySelector('.site-access-list summary').click()");
        assert.equal(await previewPanel("document.querySelector('.site-access-list').open"), true);
        if (process.env.E2E_SCREENSHOT_DIR) {
          const expanded = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
          await fs.writeFile(
            path.join(process.env.E2E_SCREENSHOT_DIR, `site-access-expanded-${width}.png`),
            Buffer.from(expanded.data, 'base64'),
          );
        }
        await previewPanel("document.querySelector('.site-access-list summary').click()");
        assert.equal(await previewPanel("document.querySelector('.site-access-list').open"), false);
        await previewPanel("document.querySelector('.site-access-add summary').click()");
        if (process.env.E2E_SCREENSHOT_DIR) {
          const form = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
          await fs.writeFile(
            path.join(process.env.E2E_SCREENSHOT_DIR, `site-access-form-${width}.png`),
            Buffer.from(form.data, 'base64'),
          );
        }
        await previewPanel("document.querySelector('.site-access-add summary').click()");
        await previewPanel("document.querySelector('.site-access-defaults summary').click()");
        const defaultLayout = await previewPanel(`(() => {
          const section = document.querySelector('.site-access-defaults');
          return {overflow:section.scrollWidth > section.clientWidth,
            count:section.querySelectorAll('.site-access-default').length};
        })()`);
        assert.equal(defaultLayout.overflow, false);
        assert.equal(defaultLayout.count, 14);
        if (process.env.E2E_SCREENSHOT_DIR) {
          const defaults = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
          await fs.writeFile(
            path.join(process.env.E2E_SCREENSHOT_DIR, `site-access-defaults-${width}.png`),
            Buffer.from(defaults.data, 'base64'),
          );
        }
        await previewPanel("document.querySelector('.site-access-defaults summary').click()");
      }
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
      await previewPanel("document.querySelector('.settings-button').click()");
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(billing)},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      request = await askLoop('Site access: read-only billing', tab);
      const context = request.request.context.pages[0];
      assert.ok(context.contextId, JSON.stringify(context));
      const read = await action('read-page', { contextId: context.contextId, offset: 0 });
      assert.equal(read.failed, false, JSON.stringify(read));
      assert.equal(
        (await action('use-current-tab', { contextId: context.contextId })).failed,
        false,
      );
      let found = await action('find', { selector: '#input' });
      const input = found.observation.page.matches[0].ref;
      const fill = await action('fill', { ref: input, text: 'must stay blocked' });
      assert.equal(fill.failed, true);
      assert.ok(fill.results.some((result) => result.error?.code === 'SITE_READ_ONLY'));
      const click = await action('click', { x: 100, y: 100 });
      assert.equal(click.failed, true);
      assert.ok(click.results.some((result) => result.error?.code === 'SITE_READ_ONLY'));
      assert.equal(
        (await action('scroll', { x: 100, y: 100, direction: 'down', pixels: 120 })).failed,
        false,
      );
      const observation = await action('observe');
      assert.equal(observation.failed, false, JSON.stringify(observation));
      assert.ok(observation.observation.page.screenshot);
      await decision(request, { kind: 'done', text: 'Read-only verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      const framed = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'billing-with-restricted-frame')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${framed.id})`)).status === 'complete',
      );
      request = await askLoop('Site access: restricted child screenshots', framed);
      assert.equal(
        (await action('use-current-tab', { contextId: request.request.context.pages[0].contextId }))
          .failed,
        false,
      );
      const hiddenFrame = await action('observe');
      assert.equal(hiddenFrame.failed, true);
      assert.ok(hiddenFrame.results.some((result) => result.error?.code === 'BLOCKED_FRAME'));
      assert.equal(hiddenFrame.observation?.page?.screenshot, undefined);
      await decision(request, { kind: 'done', text: 'Restricted frame capture denied' });
      await eventually(async () => !(await panelState()).chatBusy);
      await previewPanel(`chrome.tabs.remove(${framed.id})`);
      const interactive = await previewPanel(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-grant', origin, mode: 'interactive', durationMinutes: null })})`,
      );
      assert.equal(interactive.ok, true, JSON.stringify(interactive));
      assert.equal((await panelState()).siteAccess.grants[0].expiresAt, null);
      request = await askLoop('Site access: interactive billing', tab);
      assert.equal(
        (await action('use-current-tab', { contextId: request.request.context.pages[0].contextId }))
          .failed,
        false,
      );
      found = await action('find', { selector: '#input' });
      assert.equal(
        (
          await action('fill', {
            ref: found.observation.page.matches[0].ref,
            text: 'Authorized draft',
          })
        ).failed,
        false,
      );
      await decision(request, { kind: 'done', text: 'Interactive verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      const id = (await panelState()).siteAccess.grants[0].id;
      const revoke = await previewPanel(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-revoke', id })})`,
      );
      assert.equal(revoke.ok, true);
      const state = await panelState();
      assert.equal(state.siteAccess.grants.length, 0);
      assert.ok(state.siteAccess.audit.some((entry) => entry.action === 'fill' && !entry.allowed));
      assert.ok(
        state.siteAccess.audit.some((entry) => entry.action === 'read-page' && entry.allowed),
      );
      assert.ok(state.siteAccess.audit.every((entry) => entry.origin === origin));
      request = await askLoop('Site access: revoked billing', tab);
      assert.equal(request.request.context.pages[0].contextId, undefined);
      assert.equal((await action('open', { url: billing })).failed, true);
      await decision(request, { kind: 'done', text: 'Revocation verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      const defaultBilling = (await panelState()).siteAccess.defaults.find(
        (rule) => rule.kind === 'url-regex' && rule.pattern.includes('billing'),
      );
      assert.ok(defaultBilling);
      const setDefault = async (enabled, mode) => {
        const result = await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-default', id: defaultBilling.id, enabled, mode })})`,
        );
        assert.equal(result.ok, true, JSON.stringify(result));
      };
      await setDefault(false, 'denied');
      request = await askLoop('Site rules: disabled default permits billing', tab);
      assert.ok(request.request.context.pages[0].contextId);
      assert.equal(
        (await action('use-current-tab', { contextId: request.request.context.pages[0].contextId }))
          .failed,
        false,
      );
      found = await action('find', { selector: '#input' });
      assert.equal(
        (
          await action('fill', {
            ref: found.observation.page.matches[0].ref,
            text: 'No hidden billing ban',
          })
        ).failed,
        false,
      );
      await decision(request, { kind: 'done', text: 'Configurable default verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      await setDefault(true, 'read-only');
      request = await askLoop('Site rules: readonly default', tab);
      assert.ok(request.request.context.pages[0].contextId);
      assert.equal(
        (await action('use-current-tab', { contextId: request.request.context.pages[0].contextId }))
          .failed,
        false,
      );
      const defaultDenied = await action('click', { x: 100, y: 100 });
      assert.ok(defaultDenied.results.some((result) => result.error?.code === 'SITE_READ_ONLY'));
      await decision(request, { kind: 'done', text: 'Readonly default verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      await setDefault(true, 'denied');
      const hostname = new URL(url).hostname;
      const regex = '^' + hostname.replace(/\./g, '\\.') + '$';
      const addRule = async (pattern, matchType, mode) => {
        const response = await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-grant', origin: pattern, matchType, mode, durationMinutes: 15 })})`,
        );
        assert.equal(response.ok, true, JSON.stringify(response));
      };
      await addRule(regex, 'domain-regex', 'read-only');
      request = await askLoop('Site rules: hostname regex billing', tab);
      assert.ok(request.request.context.pages[0].contextId);
      await decision(request, { kind: 'done', text: 'Regex rule verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      await addRule(hostname, 'domain', 'denied');
      request = await askLoop('Site rules: newest domain denies', tab);
      assert.equal(request.request.context.pages[0].contextId, undefined);
      await decision(request, { kind: 'done', text: 'Newest matching deny verified' });
      await eventually(async () => !(await panelState()).chatBusy);
      for (const rule of (await panelState()).siteAccess.grants)
        assert.equal(
          (
            await previewPanel(
              `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-revoke', id: rule.id })})`,
            )
          ).ok,
          true,
        );
      await previewPanel(`chrome.tabs.remove(${tab.id})`);
      await workerEval('globalThis.debuggerCalls = []');
    },
  );
  async function checkCoordinateChildRules(scrolled) {
    const tab = await previewPanel(
      `chrome.tabs.create({url:${JSON.stringify(url + 'access-pointer-parent' + (scrolled ? '-scrolled' : ''))},active:true})`,
    );
    await eventually(
      async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
    );
    const childOrigin = `http://localhost:${site.address().port}`;
    for (const mode of ['denied', 'read-only', 'interactive']) {
      assert.equal(
        (
          await previewPanel(
            `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-grant', origin: childOrigin, mode, durationMinutes: 15 })})`,
          )
        ).ok,
        true,
      );
      let request = await askLoop(
        `OOPIF pointer${scrolled ? ' after page scroll' : ''}: ${mode}`,
        tab,
      );
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        return request.request.execution;
      };
      assert.equal(
        (
          await action('use-current-tab', {
            contextId: request.request.context.pages[0].contextId,
          })
        ).failed,
        false,
      );
      if (scrolled) {
        const position = await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'scrollTo(0,1900);scrollY',returnByValue:true})`,
        );
        assert.equal(position.result.value, 1900);
      }
      const click = await action('click', { x: 60, y: 150 });
      if (mode === 'interactive') {
        assert.equal(click.failed, false, JSON.stringify(click));
        const proof = await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'({count:window.childClicks,point:window.childClickPoint,scrollY})',returnByValue:true})`,
        );
        assert.equal(proof.result.value.count, 1);
        assert.deepEqual(proof.result.value.point, { x: 60, y: 50 });
        assert.equal(proof.result.value.scrollY, scrolled ? 1900 : 0);
      } else {
        const code = mode === 'denied' ? 'BLOCKED_URL' : 'SITE_READ_ONLY';
        assert.ok(
          click.results.some((result) => result.error?.code === code),
          JSON.stringify(click),
        );
        for (const [method, params] of [
          ['hover', { x: 60, y: 150 }],
          ['drag', { from: { x: 60, y: 150 }, to: { x: 90, y: 160 }, steps: 2 }],
          ...(mode === 'denied'
            ? [['scroll', { x: 60, y: 150, direction: 'down', pixels: 50 }]]
            : []),
        ]) {
          const denied = await action(method, params);
          assert.ok(
            denied.results.some((result) => result.error?.code === code),
            JSON.stringify(denied),
          );
        }
        const proof = await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'window.childClicks',returnByValue:true})`,
        );
        assert.equal(proof.result.value, 0);
      }
      if (mode === 'read-only') {
        // Text and keys go to the focus chain only (#35, OPENM-1471): an unfocused
        // read-only child does not block typing into the allowed parent.
        const found = await action('find', { selector: '#parent-input' });
        const fill = await action('fill', {
          ref: found.observation.page.matches[0].ref,
          text: 'parent only',
        });
        assert.equal(fill.failed, false, JSON.stringify(fill));
        const key = await action('keypress', { key: 'a' });
        assert.equal(key.failed, false, JSON.stringify(key));
        const proof = await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'document.querySelector("#parent-input").value',returnByValue:true})`,
        );
        assert.equal(proof.result.value, 'parent onlya');
        // Reverse direction: once the read-only child holds focus, key input
        // would go to it and is refused, naming the child origin.
        await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'document.querySelector("iframe").focus()',returnByValue:true})`,
        );
        const focusedKey = await action('keypress', { key: 'b' });
        const refused = focusedKey.results.find(
          (result) => result.error?.code === 'SITE_READ_ONLY',
        );
        assert.ok(refused, JSON.stringify(focusedKey));
        assert.ok(refused.error.message.includes(childOrigin));
        const after = await workerEval(
          `chrome.debugger.sendCommand({tabId:${tab.id}},'Runtime.evaluate',{expression:'document.querySelector("#parent-input").value',returnByValue:true})`,
        );
        assert.equal(after.result.value, 'parent onlya');
      }
      assert.ok(
        (await cdp('Target.getTargets')).targetInfos.some(
          (target) => target.type === 'iframe' && target.url.includes('/billing-pointer-child'),
        ),
      );
      await decision(request, { kind: 'done', text: 'OOPIF boundary verified' });
      await eventually(async () => !(await panelState()).chatBusy);
    }
    const rule = (await panelState()).siteAccess.grants.find(
      (grant) => grant.origin === childOrigin,
    );
    assert.equal(
      (
        await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-revoke', id: rule.id })})`,
        )
      ).ok,
      true,
    );
    await previewPanel(`chrome.tabs.remove(${tab.id})`);
  }
  for (const scrolled of [false, true])
    await check(
      `site access: coordinate actions enforce cross-process child rules${scrolled ? ' after page scroll' : ''}`,
      () => checkCoordinateChildRules(scrolled),
    );
  await check(
    'mixed attachments support picker, paste, drop, persistent previews and task cleanup',
    async () => {
      const images = await previewPanel(`(() => {
        const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 300;
        const c = canvas.getContext('2d');
        c.fillStyle = '#f2e6fc'; c.fillRect(0,0,480,300);
        c.fillStyle = '#702d91'; c.fillRect(28,28,424,120);
        c.fillStyle = '#fff'; c.font = '28px sans-serif'; c.fillText('Image attachment',50,100);
        c.fillStyle = '#492b58'; c.font = '20px sans-serif'; c.fillText('Original pixels reach the Agent',28,210);
        return ['image/png','image/jpeg','image/webp'].map((type,i) => ({
          name:['reference.png','photo.jpg','design.webp'][i],type,data:canvas.toDataURL(type).split(',')[1]
        }));
      })()`);
      const gif = {
        name: 'animation.gif',
        type: 'image/gif',
        data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
      };
      const attach = (files, method = 'picker') =>
        previewPanel(`(() => {
        const transfer = new DataTransfer();
        for (const file of ${JSON.stringify(files)}) transfer.items.add(new File([
          Uint8Array.from(atob(file.data), c => c.charCodeAt(0))
        ],file.name,{type:file.type}));
        if (${JSON.stringify(method)} === 'picker') {
          const input = document.querySelector('#attachment-upload'); input.files = transfer.files;
          input.dispatchEvent(new Event('change',{bubbles:true}));
        } else if (${JSON.stringify(method)} === 'paste') {
          document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
        } else {
          document.querySelector('#chat-form').dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true,cancelable:true}));
        }
      })()`);
      await attach(images);
      await eventually(() =>
        previewPanel("document.querySelectorAll('.draft-attachments img').length === 3"),
      );
      await attach([gif], 'drop');
      await eventually(() =>
        previewPanel("document.querySelectorAll('.draft-attachments img').length === 4"),
      );
      await attach([{ ...images[0], name: 'clipboard.png' }], 'paste');
      await eventually(() =>
        previewPanel("document.querySelectorAll('.draft-attachments img').length === 5"),
      );
      await attach([{ name: 'empty.pdf', type: 'application/pdf', data: '' }]);
      await eventually(() => previewPanel("!!document.querySelector('.attachment-error')"));
      await attach([{ name: 'broken.png', type: 'image/png', data: 'aGVsbG8=' }]);
      await eventually(() =>
        previewPanel(
          "document.querySelector('.attachment-error')?.textContent.includes('图片无法读取') || document.querySelector('.attachment-error')?.textContent.includes('could not be read')",
        ),
      );
      await previewPanel("document.querySelectorAll('.attachment-item-remove')[4].click()");
      assert.equal(
        await previewPanel("document.querySelectorAll('.draft-attachments img').length"),
        4,
      );
      const documents = [
        {
          name: 'report.pdf',
          type: 'application/pdf',
          data: Buffer.from('%PDF-1.7\nattachment test').toString('base64'),
        },
        {
          name: 'report.docx',
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          data: 'UEsDBAECAwQ=',
        },
        {
          name: 'budget.xlsx',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          data: 'UEsDBAUCAwQ=',
        },
        { name: 'archive.zip', type: 'application/zip', data: 'UEsDBAYCAwQ=' },
      ];
      await attach(documents.slice(0, 2));
      await attach(documents.slice(2), 'drop');
      await eventually(() =>
        previewPanel(
          "document.querySelectorAll('.draft-attachments .file-attachment').length === 4",
        ),
      );
      await previewPanel(`(() => {
        const input = document.querySelector('#message');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Images: compare these pictures');
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
      const screenshot = async (name) => {
        if (!process.env.E2E_SCREENSHOT_DIR) return;
        await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
        const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, name + '.png'),
          Buffer.from(data, 'base64'),
        );
      };
      for (const width of [320, 400]) {
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width, height: 820, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        assert.equal(
          await previewPanel(`(() => {
          const r = document.querySelector('#chat-form').getBoundingClientRect();
          return document.documentElement.scrollWidth <= innerWidth && r.bottom <= innerHeight &&
            [...document.querySelectorAll('.draft-attachments img')].every(img => img.complete && img.naturalWidth > 0);
        })()`),
          true,
          'image composer fits the narrow sidebar and previews decode',
        );
        await screenshot('attachment-list-draft-' + width);
        await previewPanel("document.querySelector('.draft-attachments').scrollLeft = 10000");
        await screenshot('file-attachments-draft-' + width);
        await previewPanel("document.querySelector('.draft-attachments').scrollLeft = 0");
      }
      await previewPanel("document.querySelector('#send').click()");
      const request = await eventually(() =>
        chatMessages.find((m) => m.text === 'Images: compare these pictures'),
      );
      // onRequest replaces C4 delivery in this isolated harness. Run the same
      // production materializer used by that delivery, without contacting a live Agent.
      const content = request.attachmentScope.materialize(request.request).message.content;
      assert.equal(content.length, 9);
      for (const [i, original] of [...images, gif, ...documents].entries()) {
        const image = content[i + 1];
        const isImage = original.type.startsWith('image/');
        assert.equal(image.type, isImage ? 'image' : 'file');
        assert.equal(image.name, original.name);
        assert.equal(image[isImage ? 'imageReadRequired' : 'fileReadRequired'], true);
        assert.equal(path.extname(image.path), path.extname(original.name));
        assert.equal(image.data, undefined);
        assert.equal(image.preview, undefined);
        assert.equal(
          (await fs.readFile(image.path)).toString('base64'),
          original.data,
          'original image bytes arrive unchanged on the Agent host',
        );
      }
      const saved = (await panelState()).chat.find((m) => m.id === request.chatId);
      assert.equal(saved.attachments.length, 8);
      assert.ok(
        saved.attachments.every(
          (a) =>
            !a.data &&
            !a.path &&
            (a.type === 'image' ? a.preview.startsWith('data:image/jpeg;base64,') : !a.preview),
        ),
      );
      await eventually(() =>
        previewPanel(
          "!document.querySelector('.draft-attachments') && document.querySelectorAll('.message-attachments img').length === 4",
        ),
      );
      await decision(request, { kind: 'done', text: 'Images received.' });
      await eventually(async () => !(await panelState()).chatBusy);
      for (const attachment of content.filter((item) => item.type !== 'text')) {
        await assert.rejects(fs.access(attachment.path), { code: 'ENOENT' });
      }
      await screenshot('attachment-list-sent');
      await cdp('Page.reload', {}, sessionId);
      await eventually(() =>
        previewPanel("document.querySelectorAll('.message-attachments img').length === 4"),
      );
      assert.equal(
        await previewPanel(
          "document.querySelectorAll('.message-attachments .file-attachment').length",
        ),
        4,
      );
      await attach([images[0]]);
      await eventually(() =>
        previewPanel("document.querySelectorAll('.draft-attachments img').length === 1"),
      );
      await previewPanel("document.querySelector('#send').click()");
      const imageOnly = await eventually(() =>
        chatMessages.find(
          (m) =>
            m.request?.message?.content?.length === 2 &&
            m.request.message.content[1].type === 'image',
        ),
      );
      assert.ok(
        imageOnly.text.trim(),
        'image-only sends remain compatible with the existing Remote',
      );
      await decision(imageOnly, { kind: 'done', text: 'Image received.' });
      await eventually(async () => !(await panelState()).chatBusy);
      await attach([{ name: 'unknown.custom', type: '', data: 'AAF/gP8=' }]);
      await eventually(() =>
        previewPanel(
          "document.querySelectorAll('.draft-attachments .file-attachment').length === 1",
        ),
      );
      await previewPanel("document.querySelector('#send').click()");
      const fileOnly = await eventually(() =>
        chatMessages.find(
          (m) =>
            m.request?.message?.content?.length === 2 &&
            m.request.message.content[1].type === 'file',
        ),
      );
      assert.ok(fileOnly.text.trim());
      const file = fileOnly.attachmentScope.materialize(fileOnly.request).message.content[1];
      assert.equal(file.mimeType, 'application/octet-stream');
      assert.equal(path.extname(file.path), '.custom');
      assert.equal((await fs.readFile(file.path)).toString('base64'), 'AAF/gP8=');
      await decision(fileOnly, { kind: 'done', text: 'File received.' });
      await eventually(async () => !(await panelState()).chatBusy);
      await assert.rejects(fs.access(file.path), { code: 'ENOENT' });
      await previewPanel("document.querySelector('.clear-chat-button').click()");
      await eventually(async () => (await panelState()).chat.length === 0);
      assert.equal(
        await previewPanel("document.querySelectorAll('.message-attachments img').length"),
        0,
      );
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    },
  );
  await check(
    'selected prose is previewed, sent once with its source page, and removable without CDP',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'article')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      await workerEval('debuggerCalls.length = 0');
      const select = async (selector) =>
        previewPanel(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:() => {
        const range = document.createRange(); range.selectNodeContents(document.querySelector(${JSON.stringify(selector)}));
        const selected = window.getSelection(); selected.removeAllRanges(); selected.addRange(range);
      }})`);
      await select('h2');
      await eventually(() =>
        previewPanel(
          "document.querySelector('.composer-field .selection-quote blockquote')?.textContent === 'Article ending'",
        ),
      );
      assert.equal(await previewPanel("!!document.querySelector('.current-page')"), false);
      await eventually(() =>
        previewPanel(`(() => {
        const icon = document.querySelector('.selection-chip-label img');
        return icon?.src === ${JSON.stringify(url + 'fixture-icon.svg')} && icon.complete && icon.naturalWidth > 0;
      })()`),
      );
      assert.equal(
        await previewPanel("document.querySelector('.selection-chip-label').textContent"),
        '',
      );
      assert.equal(
        await previewPanel(
          "getComputedStyle(document.querySelector('.selection-tooltip')).display",
        ),
        'none',
      );
      const fill = (text) =>
        previewPanel(`(() => {
        const input = document.querySelector('#message');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
      await fill('Selection: explain this passage');
      await previewPanel("document.querySelector('#message').focus()");
      await sleep(750);
      assert.equal(
        await previewPanel("!!document.querySelector('.selection-chip')"),
        true,
        'focusing the composer retains an existing page selection',
      );
      if (process.env.E2E_SCREENSHOT_DIR) {
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width: 360, height: 820, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
        const shot = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, 'selection-chip-360.png'),
          Buffer.from(shot.data, 'base64'),
        );
      }
      const chip = await previewPanel(`(() => {
        const r = document.querySelector('.selection-chip-label').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2};
      })()`);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...chip }, sessionId);
      await eventually(() => previewPanel("!document.querySelector('.selection-tooltip').hidden"));
      assert.equal(
        await previewPanel(`(() => {
          const r = document.querySelector('.selection-tooltip').getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= 0;
        })()`),
        true,
        'hover preview fits inside the narrow sidebar',
      );
      if (process.env.E2E_SCREENSHOT_DIR) {
        const shot = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, 'selection-chip-hover-360.png'),
          Buffer.from(shot.data, 'base64'),
        );
      }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, sessionId);
      await eventually(() => previewPanel("document.querySelector('.selection-tooltip').hidden"));
      await previewPanel("document.querySelector('#send').click()");
      const request = await eventually(() =>
        chatMessages.find((m) => m.text === 'Selection: explain this passage'),
      );
      const quote = request.request.message.content[1];
      assert.equal(quote.type, 'quote');
      assert.equal(quote.text, 'Article ending');
      assert.equal(quote.truncated, false);
      assert.equal(quote.source.contextId, request.chatId);
      assert.equal(quote.source.documentId, undefined);
      assert.equal(request.request.context.pages[0].selection, undefined);
      assert.ok(
        !request.request.context.pages[0].text.includes('Article ending'),
        'selected text outside the excerpt is still attached',
      );
      assert.equal(request.request.context.pages[0].selection, undefined);
      assert.equal(
        (await panelState()).chat.find((entry) => entry.id === request.chatId).attachments[0].text,
        'Article ending',
      );
      assert.equal(
        await previewPanel("document.querySelector('.message.user').textContent"),
        'Selection: explain this passage',
        'the sent bubble shows user text while the quote and page still reach the Agent',
      );
      await eventually(() =>
        previewPanel("!document.querySelector('.composer-field .selection-quote')"),
      );
      await sleep(750);
      assert.equal(
        await previewPanel("!!document.querySelector('.composer-field .selection-quote')"),
        false,
      );
      assert.deepEqual(await workerEval('debuggerCalls'), []);
      await finishLoop(request, 'The selected ending was received.');
      await select('h1');
      await eventually(() =>
        previewPanel(
          "document.querySelector('.composer-field .selection-quote blockquote')?.textContent === 'Article heading'",
        ),
      );
      await previewPanel("document.querySelector('.selection-quote-remove').click()");
      await sleep(750);
      assert.equal(
        await previewPanel("!!document.querySelector('.composer-field .selection-quote')"),
        false,
      );
      await fill('Selection: send without a quote');
      await previewPanel("document.querySelector('#send').click()");
      const without = await eventually(() =>
        chatMessages.find((m) => m.text === 'Selection: send without a quote'),
      );
      assert.equal(without.request.context.pages[0].selection, undefined);
      assert.equal(without.request.message.content.length, 1);
      await finishLoop(without, 'No quote attached.');
      await select('h2');
      await eventually(() => previewPanel("!!document.querySelector('.selection-chip')"));
      await previewPanel(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:() => {
        window.getSelection().removeAllRanges();
      }})`);
      await eventually(() => previewPanel("!document.querySelector('.selection-chip')"));
      await sleep(750);
      assert.equal(
        await previewPanel("!!document.querySelector('.selection-chip')"),
        false,
        'cancelled page selection must not return from the observer cache',
      );
      await fill('Selection: page selection cancelled');
      await previewPanel("document.querySelector('#send').click()");
      const cancelled = await eventually(() =>
        chatMessages.find((m) => m.text === 'Selection: page selection cancelled'),
      );
      assert.equal(cancelled.request.message.content.length, 1);
      await finishLoop(cancelled, 'Cancelled selection was not attached.');
      await previewPanel(`chrome.tabs.remove(${tab.id})`);
    },
  );
  await check(
    'selected prose across video controls keeps surrounding text without editor contents or CDP',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'selection-mixed')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      await workerEval('debuggerCalls.length = 0');
      await previewPanel(`chrome.scripting.executeScript({target:{tabId:${tab.id}},func:() => {
        const range = document.createRange(); range.selectNodeContents(document.querySelector('section'));
        window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
      }})`);
      const text = await eventually(() =>
        previewPanel(
          "document.querySelector('.composer-field .selection-quote blockquote')?.textContent",
        ),
      );
      for (const expected of [
        '007初露锋芒',
        '681',
        '01:45 / 09:14',
        '1080P 60帧',
        '弹幕礼仪',
        '视频说明结尾',
      ])
        assert.ok(text.includes(expected), `mixed selection includes ${expected}: ${text}`);
      assert.ok(!text.includes('PRIVATE_'));
      await previewPanel(`(() => {
        const input = document.querySelector('#message');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Selection: explain video information');
        input.dispatchEvent(new Event('input',{bubbles:true}));
        document.querySelector('#send').click();
      })()`);
      const request = await eventually(() =>
        chatMessages.find((m) => m.text === 'Selection: explain video information'),
      );
      assert.equal(request.request.message.content[1].text, text);
      assert.deepEqual(await workerEval('debuggerCalls'), []);
      await finishLoop(request, 'Visible video information was received.');
      await previewPanel(`chrome.tabs.remove(${tab.id})`);
    },
  );
  await check(
    'chat and paginated DOM reads stay CDP-free; late control keeps the captured tab',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'article')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      await workerEval('debuggerCalls.length = 0');
      let started = performance.now();
      let request = await askLoop('Article: just say hello', tab);
      const initial = request.request.context.pages[0];
      measurements.push({
        operation: 'message context (DOM)',
        elapsedMs: Math.round(performance.now() - started),
        outputBytes: Buffer.byteLength(JSON.stringify(initial)),
        debuggerCalls: (await workerEval('debuggerCalls')).length,
      });
      assert.equal(request.request.execution.mode, 'reading');
      assert.ok(initial.text.includes('Article heading'));
      assert.ok(!JSON.stringify(initial).includes('PRIVATE_'));
      assert.ok(initial.nextOffset > 0);
      assert.equal((await panelState()).task, null);
      await finishLoop(request, 'Hello');
      assert.deepEqual(await workerEval('debuggerCalls'), []);

      request = await askLoop('Article: summarize then perform the requested action', tab);
      const context = request.request.context.pages[0];
      const other = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'next')},active:true})`,
      );
      let cursor = context.nextOffset,
        text = context.text;
      for (let chunk = 0; cursor !== null; chunk++) {
        assert.ok(chunk < 5, 'bounded article pagination');
        started = performance.now();
        await decision(request, {
          kind: 'actions',
          actions: [
            {
              method: 'read-page',
              params: {
                contextId: context.contextId,
                offset: cursor,
                contentVersion: context.contentVersion,
              },
            },
          ],
        });
        request = await nextRound(request);
        const page = request.request.execution.observation.page;
        assert.equal(
          request.request.execution.failed,
          false,
          JSON.stringify(request.request.execution),
        );
        assert.equal(request.request.execution.mode, 'reading');
        assert.equal(
          request.request.execution.tools,
          undefined,
          'read rounds do not unlock action schemas',
        );
        assert.equal(page.url, url + 'article');
        text += page.text;
        cursor = page.nextOffset;
        measurements.push({
          operation: 'read-page',
          elapsedMs: Math.round(performance.now() - started),
          outputBytes: Buffer.byteLength(JSON.stringify(page)),
          debuggerCalls: (await workerEval('debuggerCalls')).length,
        });
      }
      assert.ok(text.includes('Article ending') && text.includes('Open shadow article'));
      assert.deepEqual(await workerEval('debuggerCalls'), []);
      assert.equal((await panelState()).task, null);
      await assert.rejects(
        decision(request, {
          kind: 'actions',
          actions: [{ method: 'click', params: { ref: '@invented' } }],
        }),
        (error) => error.code === 'BAD_DECISION',
      );
      await decision(request, {
        kind: 'actions',
        actions: [{ method: 'use-current-tab', params: { contextId: context.contextId } }],
      });
      request = await nextRound(request);
      assert.equal(request.request.execution.mode, 'operating');
      assert.ok(request.request.execution.tools.some((tool) => tool.name === 'click'));
      assert.equal(request.request.execution.observation.target.id, tab.id);
      assert.ok((await workerEval('debuggerCalls')).includes('attach'));
      await decision(request, {
        kind: 'actions',
        actions: [{ method: 'click', params: { ref: refIn(request, 'Article action') } }],
      });
      request = await nextRound(request);
      assert.ok(request.request.execution.observation.page.text.includes('Action confirmed'));
      await finishLoop(request, 'Article summarized and requested action confirmed');
      await previewPanel(`chrome.tabs.remove([${tab.id},${other.id}])`);
    },
  );
  await check(
    'same-URL reload invalidates read and control contexts before debugger attachment',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'article')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      let request = await askLoop('Article: stale document', tab);
      const contextId = request.request.context.pages[0].contextId;
      const before = await previewPanel(
        `chrome.webNavigation.getFrame({tabId:${tab.id},frameId:0})`,
      );
      await previewPanel(`chrome.tabs.reload(${tab.id})`);
      await eventually(
        async () =>
          (await previewPanel(`chrome.webNavigation.getFrame({tabId:${tab.id},frameId:0})`))
            ?.documentId !== before.documentId &&
          (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      await workerEval('debuggerCalls.length = 0');
      for (const method of ['read-page', 'use-current-tab']) {
        await decision(request, { kind: 'actions', actions: [{ method, params: { contextId } }] });
        request = await nextRound(request);
        assert.equal(request.request.execution.mode, 'reading');
        assert.ok(
          request.request.execution.results.some((result) => result.error?.code === 'PAGE_CHANGED'),
        );
      }
      assert.deepEqual(await workerEval('debuggerCalls'), []);
      await finishLoop(request, 'The captured page reloaded; send a new message');
      await previewPanel(`chrome.tabs.remove(${tab.id})`);
    },
  );
  await check(
    'live preview streams real background-tab frames, stays anchored, and freezes on completion',
    async () => {
      let request = await askLoop('Preview the research board');
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
      };
      await action('open', { url: url + 'preview' });
      const tab = (await panelState()).task.tabId;
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
      assert.equal(await previewPanel("!!document.querySelector('.preview-restore')"), false);
      const other = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'next')},active:true})`,
      );
      await eventually(() =>
        previewPanel("document.querySelector('.live-preview-image')?.naturalWidth > 0"),
      );
      const first = await previewPanel(
        "Number(document.querySelector('.live-preview').dataset.frameSequence)",
      );
      await eventually(
        async () =>
          (await previewPanel(
            "Number(document.querySelector('.live-preview').dataset.frameSequence)",
          )) >
          first + 2,
      );
      await previewPanel(`chrome.tabs.update(${tab},{active:true})`);
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
      await previewPanel(`chrome.tabs.update(${other.id},{active:true})`);
      await eventually(() => previewPanel("!!document.querySelector('.live-preview-image')"));
      const second = await previewPanel(
        "Number(document.querySelector('.live-preview').dataset.frameSequence)",
      );
      await eventually(
        async () =>
          (await previewPanel(
            "Number(document.querySelector('.live-preview').dataset.frameSequence)",
          )) >
          second + 2,
      );
      assert.equal(
        await previewPanel("Number(document.querySelector('.live-preview').dataset.tabId)"),
        tab,
      );
      assert.equal(
        (await previewPanel(`chrome.tabs.get(${other.id})`)).active,
        true,
        'streaming does not steal focus',
      );
      const save = async (name) => {
        if (!process.env.E2E_SCREENSHOT_DIR) return;
        await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
        const shot = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, name + '.png'),
          Buffer.from(shot.data, 'base64'),
        );
      };
      for (const width of [380, 320]) {
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width, height: 820, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 }, sessionId);
        await sleep(160);
        const layout = await previewPanel(`(() => {
        const card=document.querySelector('.live-preview').getBoundingClientRect();
        const field=document.querySelector('.composer-field').getBoundingClientRect();
        return { width:card.width,height:card.height,right:card.right,fieldRight:field.right,gap:field.top-card.bottom,
          x:card.x+card.width/2,y:card.y+50,opacity:getComputedStyle(document.querySelector('.live-preview-actions')).opacity,
          overflow:document.documentElement.scrollWidth>innerWidth };
      })()`);
        assert.equal(layout.width, 240);
        assert.ok(Math.abs(layout.height - 166) < 1);
        assert.ok(Math.abs(layout.right - layout.fieldRight) < 2);
        assert.ok(Math.abs(layout.gap - 8) < 2);
        assert.equal(layout.overflow, false);
        assert.equal(layout.opacity, '0');
        await save('live-preview-default-' + width);
        await cdp(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: layout.x, y: layout.y },
          sessionId,
        );
        await eventually(
          async () =>
            (await previewPanel(
              "getComputedStyle(document.querySelector('.live-preview-actions')).opacity",
            )) === '1',
        );
        await save('live-preview-hover-' + width);
        await previewPanel("document.querySelector('.live-preview').focus()");
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 }, sessionId);
        assert.equal(
          await previewPanel(
            "getComputedStyle(document.querySelector('.live-preview-actions')).opacity",
          ),
          '1',
        );
        await previewPanel('document.activeElement.blur()');
      }
      const controlledSession = (await panelState()).task.sessionId;
      await previewPanel("document.querySelector('.preview-close').click()");
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
      assert.equal(await previewPanel("!!document.querySelector('.preview-restore')"), true);
      assert.equal(await previewPanel("!!document.querySelector('#stop-task')"), true);
      assert.equal((await panelState()).task.sessionId, controlledSession);
      await save('live-preview-closed-320');
      await action('new-tab', { url: url + 'preview?second' });
      const secondTab = (await panelState()).task.tabId;
      assert.notEqual(secondTab, tab);
      assert.equal(await previewPanel("!!document.querySelector('.live-preview')"), false);
      await previewPanel(`chrome.tabs.update(${other.id},{active:true})`);
      await eventually(() => previewPanel("!!document.querySelector('.preview-restore')"));
      await previewPanel("document.querySelector('.preview-restore').click()");
      await eventually(() =>
        previewPanel(
          `Number(document.querySelector('.live-preview')?.dataset.tabId) === ${secondTab} && document.querySelector('.live-preview-image')?.naturalWidth > 0`,
        ),
      );
      await action('switch-tab', { tabId: tab });
      // The Agent changes its target without changing the user's active tab.
      await previewPanel(`chrome.tabs.update(${tab},{active:true})`);
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
      await previewPanel(`chrome.tabs.update(${other.id},{active:true})`);
      await eventually(() =>
        previewPanel(
          `Number(document.querySelector('.live-preview')?.dataset.tabId) === ${tab} && document.querySelector('.live-preview-image')?.naturalWidth > 0`,
        ),
      );
      await finishLoop(request, 'Preview fixture complete');
      await eventually(
        async () =>
          (await previewPanel("document.querySelector('.live-preview').dataset.status")) ===
          'completed',
      );
      assert.equal(await previewPanel("!!document.querySelector('.live-preview-completed')"), true);
      assert.equal(await previewPanel("!!document.querySelector('#stop-task')"), false);
      await sleep(200);
      const frozen = await previewPanel(
        "document.querySelector('.live-preview').dataset.frameSequence",
      );
      await sleep(400);
      assert.equal(
        await previewPanel("document.querySelector('.live-preview').dataset.frameSequence"),
        frozen,
      );
      await save('live-preview-completed-320');
      await previewPanel("document.querySelector('.preview-view').click()");
      await eventually(async () => (await previewPanel(`chrome.tabs.get(${tab})`)).active);
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
      await previewPanel(`chrome.tabs.update(${other.id},{active:true})`);
      await eventually(() =>
        previewPanel("document.querySelector('.live-preview')?.dataset.status === 'completed'"),
      );
      await previewPanel(`chrome.tabs.remove([${tab},${other.id},${secondTab}])`);
      await eventually(() => previewPanel("document.querySelector('.preview-view').disabled"));
      await previewPanel("chrome.runtime.sendMessage({type:'remote-chat-clear'})");
      await eventually(() => previewPanel("!document.querySelector('.live-preview')"));
    },
  );
  await check(
    'extension loop answers ordinary chat without opening or controlling tabs',
    async () => {
      const before = (await previewPanel('chrome.tabs.query({})')).map((tab) => tab.id);
      const request = await askLoop('Loop: just say hello');
      assert.equal(request.request.execution.protocol, 'browser-decision-v1');
      assert.equal(
        request.request.execution.tools.length,
        3,
        'ordinary chat does not receive the entire browser catalog',
      );
      await eventually(async () => (await panelState()).chatBusy);
      await previewPanel(`(() => {
        const input = document.querySelector('#message');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Draft for later');
        input.dispatchEvent(new Event('input', {bubbles:true}));
      })()`);
      assert.equal(await previewPanel("document.querySelector('#message').disabled"), false);
      assert.equal(await previewPanel("document.querySelector('#send').disabled"), false);
      assert.equal(await previewPanel("document.querySelector('#send').type"), 'button');
      await previewPanel(`(() => {
        document.querySelector('#message').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}));
        document.querySelector('#chat-form').dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
      })()`);
      assert.deepEqual(
        await previewPanel(
          "chrome.runtime.sendMessage({type:'remote-chat-send',message:{role:'user',content:[{type:'text',text:'Duplicate request'}]}})",
        ),
        { ok: false, error: 'ui.error.chatBusy' },
      );
      assert.equal((await panelState()).chat.at(-1).text, 'Loop: just say hello');
      await finishLoop(request, 'Hello from structured decision');
      await eventually(() => previewPanel("!document.querySelector('#send').disabled"));
      assert.equal(
        await previewPanel("document.querySelector('#message').value"),
        'Draft for later',
      );
      assert.equal((await panelState()).chatBusy, false);
      assert.deepEqual(
        (await previewPanel('chrome.tabs.query({})')).map((tab) => tab.id),
        before,
      );
    },
  );
  await check(
    'composer stops plain chat, waits for the runtime key receipt, and preserves the next draft',
    async () => {
      const request = await askLoop('Stop this pending reply');
      await eventually(() => previewPanel("document.querySelector('#send').type === 'button'"));
      const draft = await previewPanel("document.querySelector('#message').value");
      const before = stopMessages.length;
      await previewPanel("document.querySelector('#send').click()");
      await eventually(async () => (await panelState()).stopping);
      assert.equal(await previewPanel("document.querySelector('#send').disabled"), true);
      await previewPanel("document.querySelector('#send').click()");
      await eventually(async () => !(await panelState()).chatBusy);
      assert.equal(stopMessages.length, before + 1);
      assert.equal(stopMessages.at(-1).taskId, request.chatId);
      assert.equal(await previewPanel("document.querySelector('#message').value"), draft);
      assert.equal(await previewPanel("document.querySelector('#send').type"), 'submit');
      assert.equal(
        (await panelState()).chat.find((m) => m.id === request.chatId).loopStatus,
        'stopped',
      );
      const next = await askLoop('New task after stopping');
      await finishLoop(next, 'Next task completed');
    },
  );
  await check(
    'extension loop validates before input, batches fill+Enter and follows its actual popup',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'loop')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      let request = await askLoop('Loop: search in the captured page', tab);
      const initial = request;
      await decision(request, {
        kind: 'actions',
        actions: [
          {
            method: 'use-current-tab',
            params: { contextId: request.request.context.pages[0].contextId },
          },
        ],
      });
      request = await nextRound(request);
      assert.equal(request.request.execution.observation.target.id, tab.id);
      const ref = refIn(request, 'Popup query');
      await assert.rejects(
        decision(request, {
          kind: 'actions',
          actions: [
            { method: 'fill', params: { ref, text: 'MUST NOT RUN' } },
            { method: 'click', params: {} },
          ],
        }),
        (error) => error.code === 'BAD_DECISION',
      );
      for (const route of ['/rpc', '/chat']) {
        assert.equal(
          (
            await fetch(rpcUrl + route, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
          ).status,
          404,
        );
      }
      const unrelated = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'next?personal=1')},active:true})`,
      );
      const value = {
        kind: 'actions',
        memory: 'Need actual search results',
        actions: [
          { method: 'fill', params: { ref, text: 'spider' } },
          { method: 'keypress', params: { key: 'Enter', ref } },
        ],
      };
      const receipt = await decision(request, value);
      assert.equal(receipt.replayed, false);
      assert.equal((await decision(request, value)).replayed, true);
      const previous = request;
      request = await nextRound(request);
      assert.equal(
        request.request.execution.failed,
        false,
        JSON.stringify(request.request.execution),
      );
      assert.ok(
        request.request.execution.observation.target.url.includes('/next?q=spider'),
        JSON.stringify({
          payload: request.request.execution,
          tabs: await previewPanel('chrome.tabs.query({})'),
        }),
      );
      assert.notEqual(request.request.execution.observation.target.id, tab.id);
      assert.notEqual(request.request.execution.observation.target.id, unrelated.id);
      assert.equal((await previewPanel(`chrome.tabs.get(${tab.id})`)).url, url + 'loop');
      const opened = (await previewPanel('chrome.tabs.query({})')).filter((t) =>
        t.url.includes('/next?q=spider'),
      );
      assert.equal(opened.length, 1, 'duplicate decisions never submit twice');
      await finishLoop(request, 'Popup search completed');
      assert.equal((await decision(previous, value)).replayed, true);
      assert.equal(
        (await previewPanel('chrome.tabs.query({})')).filter((t) =>
          t.url.includes('/next?q=spider'),
        ).length,
        1,
      );
      const run = relay.monitor.runs.find((run) => run.question === initial.text);
      assert.ok(run.steps.some((step) => step.kind === 'command' && step.title === 'keypress'));
      assert.ok(run.steps.some((step) => step.kind === 'command' && step.title === 'switch-tab'));
      assert.ok(
        !run.steps.some((step) => step.kind === 'command' && step.title === 'agent-decision'),
      );
      assert.equal(run.status, 'delivered');
    },
  );
  await check(
    'extension loop observes same-tab Enter navigation without guessed URL or false failure',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'loop')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      let request = await askLoop('Loop: submit within the same tab', tab);
      await decision(request, {
        kind: 'actions',
        actions: [
          {
            method: 'use-current-tab',
            params: { contextId: request.request.context.pages[0].contextId },
          },
        ],
      });
      request = await nextRound(request);
      const ref = refIn(request, 'Same tab query');
      await decision(request, {
        kind: 'actions',
        actions: [
          { method: 'fill', params: { ref, text: 'same' } },
          { method: 'keypress', params: { ref, key: 'Enter' } },
        ],
      });
      request = await nextRound(request);
      assert.equal(
        request.request.execution.failed,
        false,
        JSON.stringify(request.request.execution),
      );
      assert.equal(request.request.execution.observation.target.id, tab.id);
      assert.ok(request.request.execution.observation.target.url.includes('/next?q=same'));
      await finishLoop(request, 'Same-tab search completed');
    },
  );
  await check(
    'extension loop returns real scroll metrics, loads later content, and stops pending decisions',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url + 'loop')},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      let request = await askLoop('Loop: browse further down', tab);
      await decision(request, {
        kind: 'actions',
        actions: [
          {
            method: 'use-current-tab',
            params: { contextId: request.request.context.pages[0].contextId },
          },
        ],
      });
      request = await nextRound(request);
      assert.ok(request.request.execution.observation.page.viewport.remainingBelow > 0);
      await decision(request, {
        kind: 'actions',
        actions: [{ method: 'scroll', params: { direction: 'down', pixels: 800 } }],
      });
      request = await nextRound(request);
      assert.equal(
        request.request.execution.failed,
        false,
        JSON.stringify(request.request.execution),
      );
      assert.ok(request.request.execution.observation.page.viewport.scrollY > 0);
      assert.equal(request.request.execution.observation.page.scope, 'viewport');
      assert.ok(
        !request.request.execution.observation.page.text.includes('Lazy result loaded'),
        'new content below the viewport is not visible yet',
      );
      await decision(request, { kind: 'actions', actions: [{ method: 'observe', params: {} }] });
      request = await nextRound(request);
      const image = request.request.execution.observation.page.screenshot;
      assert.equal(image.data, undefined, 'image encoding must not reach Agent stdout');
      assert.equal(image.imageReadRequired, true);
      assert.equal(path.dirname(image.path), process.env.BROWSER_REMOTE_OBS_DIR);
      assert.ok(
        (await fs.readFile(image.path)).length > 100,
        'Agent host can read the real screenshot',
      );
      await previewPanel("chrome.runtime.sendMessage({type:'remote-stop'})");
      await assert.rejects(
        decision(request, {
          kind: 'actions',
          actions: [{ method: 'click', params: { x: 10, y: 10 } }],
        }),
        (error) => error.code === 'STALE_DECISION',
      );
      assert.equal((await panelState()).task, null);
      assert.ok(await previewPanel(`chrome.tabs.get(${tab.id})`), 'borrowed tab remains open');
    },
  );
  await check(
    'Agent lists, operates and closes ordinary tabs across windows and tasks',
    async () => {
      const makeTab = (address) =>
        previewPanel(`chrome.tabs.create({url:${JSON.stringify(address)}, active:true})`);
      const pageExists = (id) =>
        previewPanel(`chrome.tabs.get(${id}).then(() => true, () => false)`);
      const existing = await makeTab(url);
      const restricted = await makeTab(url + 'billing');
      const internal = await makeTab('chrome://version');
      const otherWindow = await previewPanel(
        `chrome.windows.create({url:${JSON.stringify(url + 'loop?other-window')},focused:false})`,
      );
      const [other] = await previewPanel(`chrome.tabs.query({windowId:${otherWindow.id}})`);
      const loaded = (id) =>
        eventually(
          async () => (await previewPanel(`chrome.tabs.get(${id})`)).status === 'complete',
        );
      await Promise.all([existing, restricted, internal, other].map(({ id }) => loaded(id)));
      let request = await askLoop('Open a task tab and leave it open', existing);
      const act = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        return request.request.execution;
      };
      const historical = (await act('open', { url: url + 'loop?retained' })).observation.target.id;
      await finishLoop(request, 'I left the task tab open.');
      assert.equal(await pageExists(historical), true);

      request = await askLoop('Manage these existing tabs', existing);
      assert.ok(request.request.execution.tools.some(({ name }) => name === 'close-tab'));
      let execution = await act('tabs');
      const tabs = execution.results[0].result.tabs;
      for (const id of [existing.id, other.id, historical])
        assert.equal(tabs.find((tab) => tab.id === id)?.closable, true);
      const blocked = tabs.find((tab) => tab.id === restricted.id);
      assert.equal(blocked.restricted, true);
      assert.equal(blocked.closable, false);
      assert.equal(blocked.url, undefined);
      assert.equal(blocked.title, undefined);
      assert.equal(
        tabs.find((tab) => tab.id === internal.id),
        undefined,
      );
      execution = await act('switch-tab', { tabId: restricted.id });
      assert.equal(execution.failed, true);
      assert.equal(execution.mode, 'reading');
      execution = await act('close-tab', { tabId: internal.id });
      assert.equal(execution.results[0].error.code, 'TAB_NOT_GRANTED');
      assert.equal(await pageExists(internal.id), true);

      // Close a retained prior task tab without starting a new page session.
      execution = await act('close-tab', { tabId: historical });
      assert.equal(execution.mode, 'reading');
      assert.equal(execution.results[0].result.closed, true);
      assert.equal(await pageExists(historical), false);

      execution = await act('switch-tab', { tabId: other.id });
      assert.equal(execution.observation.target.id, other.id);
      assert.equal(execution.observation.target.windowId, otherWindow.id);
      execution = await act('switch-tab', { tabId: existing.id });
      assert.equal(execution.observation.target.id, existing.id);
      const field = (await act('find', { selector: '#input' })).observation.page.matches[0].ref;
      execution = await act('fill', { ref: field, text: 'Updated from the existing user tab' });
      assert.equal(execution.failed, false);
      execution = await act('close-tab', { tabId: other.id });
      assert.equal(execution.results[0].result.closed, true);
      assert.equal(await pageExists(other.id), false);
      assert.equal(execution.observation.target.id, existing.id);
      execution = await act('close-tab', { tabId: restricted.id });
      assert.equal(execution.results[0].error.code, 'BLOCKED_URL');
      assert.equal(await pageExists(restricted.id), true);
      execution = await act('close-tab', { tabId: existing.id });
      assert.equal(execution.results[0].result.controlEnded, true);
      assert.equal(await pageExists(existing.id), false);
      await finishLoop(request, 'The requested tabs are closed.');
      await previewPanel(`chrome.tabs.remove(${JSON.stringify([internal.id, restricted.id])})`);
    },
  );
  await check(
    'extension loop edits forms and reads state while retaining the original page group',
    async () => {
      const tab = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(url)},active:true})`,
      );
      await eventually(
        async () => (await previewPanel(`chrome.tabs.get(${tab.id})`)).status === 'complete',
      );
      const group = await previewPanel(
        `chrome.tabs.group({tabIds:[${tab.id}],createProperties:{windowId:${tab.windowId}}})`,
      );
      let request = await askLoop('Loop: edit form in the original page', tab);
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        assert.equal(
          request.request.execution.failed,
          false,
          JSON.stringify(request.request.execution),
        );
        return request.request.execution.observation.page;
      };
      await action('use-current-tab', { contextId: request.request.context.pages[0].contextId });
      const find = async (selector) => (await action('find', { selector })).matches[0].ref;
      const inspect = async (selector) => action('inspect', { ref: await find(selector) });
      await action('fill', { ref: await find('#input'), text: 'A retained draft' });
      assert.equal((await inspect('#input')).value, 'A retained draft');
      await action('check', { ref: await find('#check'), checked: true });
      assert.equal((await inspect('#check')).checked, true);
      await action('select', { ref: await find('#select'), values: ['b'] });
      assert.equal((await inspect('#select')).value, 'b');
      await action('click', { ref: await find('#click') });
      assert.equal((await inspect('#click')).text, 'Clicked 1');
      await finishLoop(request, 'Form updated');
      assert.equal((await previewPanel(`chrome.tabs.get(${tab.id})`)).groupId, group);
      await previewPanel(`chrome.tabs.remove(${tab.id})`);
    },
  );
  await check('extension loop reads iframe elements and refuses sensitive input', async () => {
    let request = await askLoop('Loop: read frame and check sensitive input');
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    await action('open', { url: url + 'far-frame' });
    const field = (await action('find', { selector: 'input[type=password]' })).observation.page
      .matches[0];
    // The refusal shows an in-page card and the round waits for the owner;
    // answer "Don't allow" in the sidebar instead of sitting out the timeout.
    const fillDecision = decision(request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: field.ref, text: 'must not type' } }],
    });
    await eventually(async () => (await panelState()).siteAccessSuggestion?.sensitive, 8000);
    const asked = (await panelState()).siteAccessSuggestion;
    await previewPanel(
      `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-credential-dismiss', target: asked.target })})`,
    );
    const deniedAt = Date.now();
    await fillDecision;
    request = await nextRound(request);
    console.log(
      'Sensitive refusal answered in the sidebar; round back in',
      Date.now() - deniedAt,
      'ms',
    );
    const denied = request.request.execution;
    assert.equal(denied.failed, true);
    assert.deepEqual(
      denied.results.filter((r) => r.method === 'owner-permission').map((r) => r.status),
      ['declined'],
    );
    assert.ok(denied.results.some((result) => result.error?.code === 'SENSITIVE_INPUT'));
    const frameData = (await action('frames')).observation.page;
    const frames = Array.isArray(frameData) ? frameData : frameData.frames;
    const frame = frames.find((frame) => frame.url.includes('/frame'));
    assert.ok(frame, JSON.stringify(frameData));
    const matches = (
      await action('find', { selector: '#frame-button', frameId: frame.frameId || frame.id })
    ).observation.page.matches;
    assert.equal(matches.length, 1);
    assert.ok(matches[0].ref);
    await finishLoop(request, 'Frame read; sensitive input left to the user');
  });
  await check('owner quick-allow lets the Agent fill a password field (#68)', async () => {
    let request = await askLoop('Loop: fill a password after owner allows it');
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    const shot = async (name) => {
      if (!process.env.E2E_SCREENSHOT_DIR) return;
      await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
      // Real side panel width, not the full test window.
      await cdp(
        'Emulation.setDeviceMetricsOverride',
        { width: 400, height: 760, deviceScaleFactor: 2, mobile: false },
        sessionId,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const image = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
      await fs.writeFile(
        path.join(process.env.E2E_SCREENSHOT_DIR, name + '.png'),
        Buffer.from(image.data, 'base64'),
      );
    };
    const pageOrigin = new URL(url).origin;
    const barText = (selector) =>
      previewPanel(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
    await action('open', { url: url + 'far-frame' });
    // Default rule, no credential, no request: nothing above the chat.
    console.log('E2E68 default state bar:', JSON.stringify(await barText('.current-site-access')));
    await shot('e2e68-default');
    const ref = async () =>
      (await action('find', { selector: 'input[type=password]' })).observation.page.matches[0].ref;
    // #79: the refused fill now shows an in-page card and the round waits for the
    // owner's answer, so the sidebar prompt is answered while the round is open.
    // Resolve the ref first: find() uses up `request` and moves to the next one.
    const fieldRef = await ref();
    // The relay answers /decision with the next round, which now waits for the
    // owner, so the decision stays in flight while the sidebar is answered.
    const fillDecision = decision(request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: fieldRef, text: 'e2e-secret-68' } }],
    });
    await eventually(async () => (await panelState()).siteAccessSuggestion?.sensitive, 8000);
    const suggestion = (await panelState()).siteAccessSuggestion;
    assert.equal(suggestion?.sensitive, true, JSON.stringify(suggestion));
    assert.equal(suggestion?.credentialOrigin, undefined, JSON.stringify(suggestion));
    const card = await eventually(() => barText('.current-site-credential-request'), 8000).catch(
      () => '',
    );
    console.log('E2E68 request card:', JSON.stringify(card));
    assert.ok(card.includes(pageOrigin), card);
    assert.match(card, /Agent wants to fill a password on|Agent 想在/);
    assert.match(card, /Don't allow|不允许/);
    await shot('e2e68-prompt');
    await previewPanel(`[...document.querySelectorAll('.current-site-credential-request button')]
      .find((b) => /^(Allow 1 day|允许 1 天)$/.test(b.textContent.trim())).click()`);
    await eventually(
      async () => ((await panelState()).siteAccess?.credentials ?? []).length > 0,
      8000,
    );
    // The sidebar answer settles the in-page card: the round returns at once with
    // the refusal and exactly one owner note.
    const answeredAt = Date.now();
    await fillDecision;
    request = await nextRound(request);
    console.log('E2E68 round returned after the sidebar answer in', Date.now() - answeredAt, 'ms');
    const denied = request.request.execution;
    assert.ok(denied.results.some((result) => result.error?.code === 'SENSITIVE_INPUT'));
    const notes = denied.results.filter((result) => result.method === 'owner-permission');
    console.log('E2E68 Agent told the owner answer:', JSON.stringify(notes.map((n) => n.status)));
    assert.equal(notes.length, 1, JSON.stringify(denied.results));
    assert.equal(notes[0].status, 'allowed-site', JSON.stringify(denied.results));
    await eventually(
      async () => ((await panelState()).siteAccess?.credentials ?? []).length > 0,
      8000,
    );
    const access = (await panelState()).siteAccess;
    console.log(
      'E2E68 credential entries:',
      JSON.stringify(access.credentials.map((entry) => entry.origin)),
      'site rules:',
      access.grants.length,
    );
    // A separate permission: no site rule was created for the page.
    assert.equal(
      access.grants.some((grant) => grant.origin === new URL(url).origin),
      false,
      JSON.stringify(access.grants),
    );
    console.log('E2E68 loop still active after grant:', (await panelState()).loopActive);
    assert.equal((await panelState()).loopActive, true, 'the grant must not end the task');
    const statusLine = await eventually(
      () => barText('.current-site-access-credential'),
      5000,
    ).catch(() => '');
    console.log('E2E68 status line after allow:', JSON.stringify(statusLine));
    await shot('e2e68-after-allow');
    assert.match(
      statusLine,
      /^(Can fill passwords · 1d left|可填写密码 · 剩余 1 天)\s*·\s*(Revoke|撤回)$/,
    );
    assert.equal(
      await previewPanel("!!document.querySelector('.current-site-credential-request')"),
      false,
      'the request card collapses after the grant',
    );
    const ended = await (async () => {
      try {
        await action('find', { selector: 'input[type=password]' });
        return false;
      } catch (error) {
        return error.code === 'STALE_DECISION';
      }
    })();
    console.log('E2E68 task ended by the grant:', ended);
    // Widening a grant keeps the running task, so the Agent just retries.
    assert.equal(ended, false, 'allowing the password fill must not end the task');
    const filled = await action('fill', { ref: await ref(), text: 'e2e-secret-68' });
    assert.equal(filled.failed, false, JSON.stringify(filled.results));
    const { targetInfos } = await cdp('Target.getTargets');
    const values = [];
    for (const page of targetInfos.filter(
      (t) => t.type === 'page' && t.url.includes('far-frame'),
    )) {
      const { sessionId: pageSession } = await cdp('Target.attachToTarget', {
        targetId: page.targetId,
        flatten: true,
      });
      const real = await cdp(
        'Runtime.evaluate',
        { expression: "document.querySelector('input[type=password]').value", returnByValue: true },
        pageSession,
      );
      values.push(real.result.value);
    }
    console.log('E2E68 password values in far-frame tabs:', JSON.stringify(values));
    assert.ok(values.includes('e2e-secret-68'), JSON.stringify(values));
    const inspected = await action('inspect', { ref: await ref() });
    assert.ok(!JSON.stringify(inspected).includes('e2e-secret-68'), 'value must stay masked');
    console.log('E2E68 page value set, Agent read-back masked');
    // A custom expiring rule on the same page: widening, so the task continues.
    await previewPanel(
      `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-current-site-grant', target: suggestion.target, mode: 'interactive', durationMinutes: 1440 })})`,
    );
    const customLine = await eventually(async () => {
      const text = await barText('.current-site-access-summary');
      return /1d left|剩余 1 天|23h left|剩余 23 小时/.test(text) && text;
    }, 5000).catch(() => '');
    console.log('E2E68 custom rule line:', JSON.stringify(customLine));
    await shot('e2e68-custom-rule');
    // Settings page: add a 30-day credential entry for another exact origin.
    await previewPanel("document.querySelector('.settings-button').click()");
    await eventually(() => previewPanel("!!document.querySelector('.site-access-link')"));
    await previewPanel("document.querySelector('.site-access-link').click()");
    await eventually(() => previewPanel("!!document.querySelector('.site-access-credentials')"));
    await previewPanel("document.querySelector('.site-access-credentials summary').click()");
    assert.deepEqual(
      await previewPanel(
        "[...document.querySelector('#site-credential-duration').options].map(o=>o.value)",
      ),
      ['1', '7', '30', 'permanent'],
    );
    await cdp(
      'Runtime.evaluate',
      { expression: "document.querySelector('#site-credential-origin').focus()" },
      sessionId,
    );
    await cdp('Input.insertText', { text: 'https://accounts.example.com' }, sessionId);
    await previewPanel(`(() => {
      const select = document.querySelector('#site-credential-duration');
      const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      set.call(select, 'permanent');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await previewPanel("document.querySelector('.site-credential-add').requestSubmit()");
    await eventually(async () =>
      ((await panelState()).siteAccess?.credentials ?? []).some(
        (entry) => entry.origin === 'https://accounts.example.com',
      ),
    );
    const added = (await panelState()).siteAccess.credentials.find(
      (entry) => entry.origin === 'https://accounts.example.com',
    );
    assert.equal(added.expiresAt, null, JSON.stringify(added));
    console.log('E2E68 settings page added a long-term entry:', added.origin, added.expiresAt);
    await previewPanel(
      "document.querySelector('.site-access-credentials').scrollIntoView({block:'start'})",
    );
    await shot('e2e68-settings');
    await previewPanel("document.querySelector('.settings-button').click()");
    async function siteRuleShots() {
      for (const [mode, name, label] of [
        ['read-only', 'e2e68-read-only', /Read only|只读/],
        ['denied', 'e2e68-denied', /Deny access|禁止访问/],
      ]) {
        await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-grant', origin: pageOrigin, mode, durationMinutes: mode === 'denied' ? null : 1440 })})`,
        );
        const line = await eventually(async () => {
          const text = await barText('.current-site-access-summary');
          return label.test(text) && text;
        }, 5000).catch(() => '');
        console.log(`E2E68 ${mode} line:`, JSON.stringify(line));
        await shot(name);
      }
      for (const grant of (await panelState()).siteAccess.grants.filter(
        (entry) => entry.origin === pageOrigin,
      ))
        await previewPanel(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-site-access-revoke', id: grant.id })})`,
        );
    }
    try {
      await finishLoop(request, 'Password filled after owner allowed it');
    } finally {
      // Read-only and blocked states of the same bar (narrowing; after the task, and
      // also when the environment-dependent C4 sender above fails).
      await siteRuleShots();
    }
  });

  await check('in-page card: restricted foreground tabs report not visible (#79)', async () => {
    let request = await askLoop(
      'Loop: explain a password refusal while a browser page is in front',
    );
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    await action('open', { url: url + 'card-page' });
    const taskTab = (await panelState()).task.tabId;
    const { targetInfos } = await cdp('Target.getTargets');
    const taskTarget = targetInfos.find(
      (target) => target.type === 'page' && target.url.includes('card-page'),
    );
    const { sessionId: taskPage } = await cdp('Target.attachToTarget', {
      targetId: taskTarget.targetId,
      flatten: true,
    });
    for (const foregroundUrl of ['about:blank', 'chrome://newtab/', 'chrome://version/']) {
      const fieldRef = (await action('find', { selector: '#field' })).observation.page.matches[0]
        .ref;
      const foreground = await previewPanel(
        `chrome.tabs.create({url:${JSON.stringify(foregroundUrl)},active:true})`,
      );
      try {
        await eventually(async () =>
          previewPanel(
            `chrome.tabs.query({active:true,currentWindow:true}).then(tabs=>tabs[0]?.id===${foreground.id}&&!tabs[0]?.pendingUrl)`,
          ),
        );
        const execution = await action('fill', {
          ref: fieldRef,
          text: 'must-not-fill',
        });
        const notes = execution.results.filter((result) => result.method === 'owner-permission');
        assert.deepEqual(
          notes.map((note) => note.status),
          ['tab-not-visible'],
        );
        const fieldState = await cdp(
          'Runtime.evaluate',
          {
            expression:
              "({value:document.querySelector('#field').value,card:!!document.querySelector('[popover]')})",
            returnByValue: true,
          },
          taskPage,
        );
        assert.deepEqual(fieldState.result.value, { value: '', card: false });
        assert.equal((await panelState()).siteAccessSuggestion, undefined);
        console.log('E2E79 restricted foreground:', foregroundUrl, JSON.stringify(notes));
      } finally {
        await previewPanel(`chrome.tabs.remove(${foreground.id})`);
        await previewPanel(`chrome.tabs.update(${taskTab},{active:true})`);
      }
    }
    await finishLoop(request, 'Restricted foreground checks done');
  });

  await check('in-page card: fixed corner, real click rules, once and deny (#79)', async () => {
    let request = await askLoop('Loop: fill a password after the in-page card');
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    const opened = await action('open', { url: url + 'card-page' });
    const { targetInfos } = await cdp('Target.getTargets');
    const taskTabId = opened.observation.target.id;
    const debuggerTargets = await workerEval('chrome.debugger.getTargets()');
    const taskTarget = debuggerTargets.find((t) => t.tabId === taskTabId);
    assert.ok(taskTarget, 'the controller must select this task, not an older test tab');
    const pageTarget = targetInfos.find((t) => t.targetId === taskTarget.id);
    const { sessionId: page } = await cdp('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    const pageEval = async (expression) =>
      (await cdp('Runtime.evaluate', { expression, returnByValue: true }, page)).result.value;
    // Card buttons live in a closed shadow root: reach them through a piercing DOM read.
    const cardButtons = async () => {
      const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true }, page);
      const found = {};
      const walk = (node) => {
        if (node.nodeName === 'BUTTON') {
          const text = (node.children || []).map((c) => c.nodeValue || '').join('');
          found[text] = node.nodeId;
        }
        for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) walk(child);
      };
      walk(root);
      const boxes = {};
      for (const [text, nodeId] of Object.entries(found)) {
        const { model } = await cdp('DOM.getBoxModel', { nodeId }, page);
        const [x1, y1, , , x3, y3] = model.border;
        boxes[text] = { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
      }
      return boxes;
    };
    const realClick = async ({ x, y }) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await cdp(
          'Input.dispatchMouseEvent',
          { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 },
          page,
        );
    };
    const cardShown = () => pageEval("!!document.querySelector('[popover]')");
    const ref = async () =>
      (await action('find', { selector: '#field' })).observation.page.matches[0].ref;

    // 1. Just this once.
    let fieldRef = await ref();
    let fill = decision(request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: fieldRef, text: 'e2e-secret-79' } }],
    });
    await eventually(cardShown, 8000);
    const first = await cardButtons();
    const once = first['Just this once'] ?? first['仅这一次'];
    assert.ok(once, JSON.stringify(first));
    const { w, h } = await pageEval('({ w: innerWidth, h: innerHeight })');
    // Fixed in the bottom-right corner, not next to the field at the top left.
    assert.ok(once.x > w / 2 && once.y > h / 2, JSON.stringify({ once, w, h }));
    // An early real click (before the card is armed) decides nothing.
    await realClick(once);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await cardShown(), true, 'an early click must not answer the card');
    // The page moves the field under the pointer and fires scroll/resize: the card stays put.
    await pageEval(`moveFieldUnder(${Math.round(once.x)}, ${Math.round(once.y)})`);
    await new Promise((r) => setTimeout(r, 300));
    const moved = await cardButtons();
    assert.deepEqual(moved['Just this once'] ?? moved['仅这一次'], once, 'card must not move');
    console.log('E2E79 card fixed at', JSON.stringify(once), 'after the field moved');
    await pageEval("document.querySelector('#field').style.cssText=''");
    // Armed now (early click and resize restarted the wait): a real click is accepted.
    await new Promise((r) => setTimeout(r, 1200));
    await realClick(once);
    await fill;
    request = await nextRound(request);
    let notes = request.request.execution.results.filter((r) => r.method === 'owner-permission');
    console.log('E2E79 once notes:', JSON.stringify(notes.map((n) => n.status)));
    assert.deepEqual(
      notes.map((n) => n.status),
      ['allowed-once'],
    );
    assert.equal(await pageEval("document.querySelector('#play').dataset.clicks"), '0');
    const filled = await action('fill', { ref: await ref(), text: 'e2e-secret-79' });
    assert.equal(filled.failed, false, JSON.stringify(filled.results));
    assert.equal(await pageEval("document.querySelector('#field').value"), 'e2e-secret-79');
    console.log('E2E79 just this once: filled');

    // 2. Don't allow: the one-time grant was spent, so the card asks again.
    await pageEval("document.querySelector('#field').value=''");
    fieldRef = await ref();
    fill = decision(request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: fieldRef, text: 'must-not-fill' } }],
    });
    await eventually(cardShown, 8000);
    const second = await cardButtons();
    // A press that started before the card armed and is released after it does
    // not count: the press must come after the arm delay too.
    const early = second['Just this once'] ?? second['仅这一次'];
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...early, button: 'none' }, page);
    await cdp(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', ...early, button: 'left', clickCount: 1 },
      page,
    );
    await new Promise((r) => setTimeout(r, 1200));
    await cdp(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', ...early, button: 'left', clickCount: 1 },
      page,
    );
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await cardShown(), true, 'a press from before arming must not answer the card');
    const detailsButton = Object.entries(second).find(([label]) => /Details|详情/.test(label));
    assert.ok(detailsButton);
    await realClick(detailsButton[1]);
    await sleep(900);
    assert.equal(await cardShown(), true, 'an owner details toggle must not cancel the card');
    const expanded = await cardButtons();
    await realClick(expanded["Don't allow"] ?? expanded['不允许']);
    await fill;
    request = await nextRound(request);
    notes = request.request.execution.results.filter((r) => r.method === 'owner-permission');
    console.log('E2E79 deny notes:', JSON.stringify(notes.map((n) => n.status)));
    assert.deepEqual(
      notes.map((n) => n.status),
      ['declined'],
    );
    assert.equal(await pageEval("document.querySelector('#field').value"), '');
    console.log("E2E79 don't allow: not filled");

    // R6: inherited direction/writing-mode must never swap the allow and deny
    // locations, including a direction the page set before the card appeared.
    await pageEval(
      "document.documentElement.dir='rtl'; document.body.style.writingMode='vertical-rl'",
    );
    fieldRef = await ref();
    fill = decision(request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: fieldRef, text: 'must-not-fill-rtl' } }],
    });
    await eventually(cardShown, 8000);
    const rtl = await cardButtons();
    const denyPosition = rtl["Don't allow"] ?? rtl['不允许'];
    await pageEval(
      "document.documentElement.dir='ltr'; document.body.style.writingMode='horizontal-tb'",
    );
    await sleep(900);
    if (await cardShown()) {
      assert.deepEqual(await cardButtons(), rtl, 'a surviving card must not move any button');
      await realClick(denyPosition);
    }
    await fill;
    request = await nextRound(request);
    notes = request.request.execution.results.filter((r) => r.method === 'owner-permission');
    assert.deepEqual(
      notes.map((n) => n.status),
      ['declined'],
    );
    assert.equal(await pageEval("document.querySelector('#field').value"), '');
    console.log(
      'E2E79 RTL/writing-mode: no swapped authorization, declined or cancelled on layout change',
    );

    // A page can change zoom after the card armed, then leave it stable under
    // another control. Never re-arm that moved card, even after a long wait.
    for (const ancestor of ['document.documentElement', 'document.body']) {
      for (const zoom of ['0.5', '2']) {
        fieldRef = await ref();
        fill = decision(request, {
          kind: 'actions',
          actions: [{ method: 'fill', params: { ref: fieldRef, text: 'must-not-fill-zoom' } }],
        });
        await eventually(cardShown, 8000);
        await sleep(900);
        const beforeZoom = await cardButtons();
        await pageEval(`${ancestor}.style.zoom=${JSON.stringify(zoom)}`);
        // A real click at the old allow position must never authorize anything.
        await realClick(beforeZoom['Just this once'] ?? beforeZoom['仅这一次']);
        await fill;
        request = await nextRound(request);
        notes = request.request.execution.results.filter((r) => r.method === 'owner-permission');
        assert.deepEqual(
          notes.map((n) => n.status),
          ['declined'],
        );
        assert.equal(await cardShown(), false);
        assert.equal(await pageEval("document.querySelector('#field').value"), '');
        await pageEval(`${ancestor}.style.zoom='1'`);
        console.log('E2E79 ancestor zoom rejected:', ancestor, zoom, 'no grant, field empty');
      }
    }
    // Pre-existing CSS zoom cannot become a trusted baseline either. The normal
    // sidebar fallback remains available and no in-page grant is produced.
    await pageEval("document.body.style.zoom='2'");
    const zoomed = await action('fill', { ref: await ref(), text: 'must-not-fill-existing-zoom' });
    assert.ok(zoomed.results.some((r) => r.error?.code === 'SENSITIVE_INPUT'));
    assert.ok(!zoomed.results.some((r) => /^allowed-/.test(r.status || '')));
    assert.equal(await cardShown(), false);
    assert.equal(await pageEval("document.querySelector('#field').value"), '');
    assert.equal((await panelState()).siteAccessSuggestion?.sensitive, true);
    await pageEval("document.body.style.zoom='1'");
    console.log('E2E79 pre-existing CSS zoom: refused, no card/grant, sidebar fallback');
    await finishLoop(request, 'Card checks done');
  });
  await check('owner allows credential entry for a cross-origin login frame (#68)', async () => {
    let request = await askLoop('Loop: fill a password in an embedded login frame');
    const action = async (method, params = {}) => {
      await decision(request, { kind: 'actions', actions: [{ method, params }] });
      request = await nextRound(request);
      return request.request.execution;
    };
    await action('open', { url: url + 'login-host' });
    const frameOrigin = `http://localhost:${new URL(url).port}`;
    const frameRef = async () => {
      const data = (await action('frames')).observation.page;
      const frames = Array.isArray(data) ? data : data.frames;
      const frame = frames.find((entry) => entry.url.includes('/login-frame'));
      assert.ok(frame, JSON.stringify(data));
      return (
        await action('find', { selector: '#frame-password', frameId: frame.frameId || frame.id })
      ).observation.page.matches[0].ref;
    };
    const denied = await action('fill', { ref: await frameRef(), text: 'e2e-frame-68' });
    assert.ok(denied.results.some((result) => result.error?.code === 'SENSITIVE_INPUT'));
    const suggestion = (await panelState()).siteAccessSuggestion;
    console.log('E2E68 frame suggestion origin:', suggestion?.credentialOrigin);
    assert.equal(suggestion?.credentialOrigin, frameOrigin, JSON.stringify(suggestion));
    assert.equal(suggestion?.target.origin, new URL(url).origin);
    const shown = await eventually(
      () =>
        previewPanel(`(() => {
          const card = document.querySelector('.current-site-credential-request');
          return card && card.textContent.includes(${JSON.stringify(frameOrigin)}) &&
            [...card.querySelectorAll('button')].some((b) =>
              /^(Allow 1 day|允许 1 天)$/.test(b.textContent.trim())) ? 'found' : '';
        })()`),
      8000,
    ).catch(() => '');
    console.log('E2E68 frame prompt names the frame origin:', shown === 'found');
    assert.equal(shown, 'found', 'the request card names the refused frame origin');
    await previewPanel(`[...document.querySelector('.current-site-credential-request')
      .querySelectorAll('button')].find((b) =>
      /^(Allow 1 day|允许 1 天)$/.test(b.textContent.trim())).click()`);
    await eventually(
      async () =>
        ((await panelState()).siteAccess?.credentials ?? []).some(
          (entry) => entry.origin === frameOrigin,
        ),
      8000,
    );
    assert.equal((await panelState()).loopActive, true, 'the grant must not end the task');
    const filled = await action('fill', { ref: await frameRef(), text: 'e2e-frame-68' });
    assert.equal(filled.failed, false, JSON.stringify(filled.results));
    const { targetInfos } = await cdp('Target.getTargets');
    const values = [];
    for (const target of targetInfos.filter((t) => t.url.includes('/login-frame'))) {
      const { sessionId: frameSession } = await cdp('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true,
      });
      const real = await cdp(
        'Runtime.evaluate',
        { expression: "document.querySelector('#frame-password').value", returnByValue: true },
        frameSession,
      );
      values.push(real.result.value);
    }
    console.log('E2E68 frame password values:', JSON.stringify(values));
    assert.ok(values.includes('e2e-frame-68'), JSON.stringify(values));
    await finishLoop(request, 'Password filled in the embedded frame');
  });
  await check(
    'viewport observation reads all 200 rows and keeps screenshots explicit',
    async () => {
      const started = performance.now();
      let request = await askLoop('Viewport: collect 200 app rows');
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        return request.request.execution;
      };
      let e = await action('open', { url: url + 'observation-list' });
      const seen = new Set();
      let outputBytes = 0,
        screens = 0;
      for (;;) {
        assert.equal(e.failed, false, JSON.stringify(e));
        const page = e.observation.page;
        assert.equal(page.scope, 'viewport');
        assert.equal(page.truncated, false);
        assert.equal(page.screenshot, undefined, 'successful reading does not request screenshots');
        outputBytes += Buffer.byteLength(JSON.stringify(e));
        const ranks = [...page.text.matchAll(/App (\d{3})/g)].map((m) => Number(m[1]));
        assert.ok(ranks.length > 0, page.text);
        assert.ok(
          page.text.includes('Revenue USD') && page.text.includes('Downloads'),
          'injected data columns remain readable',
        );
        if (screens === 0)
          assert.ok(
            page.text.includes('/observation-list?category=health'),
            'actual visible link URL is supplied',
          );
        if (screens === 0)
          assert.ok(
            !ranks.includes(200) && ranks.length < 60,
            'only the current screen is returned',
          );
        const size = seen.size;
        ranks.forEach((rank) => seen.add(rank));
        assert.ok(seen.size > size, 'each scroll reveals new app rows');
        screens++;
        if (!page.viewport.remainingBelow) break;
        assert.ok(screens < 25, 'bounded 200-row scan');
        e = await action('scroll', {
          direction: 'down',
          pixels: Math.min(2000, Math.floor(page.viewport.height * 0.85)),
        });
      }
      assert.equal(seen.size, 200, 'every app row was observed');
      const hidden = (await action('find', { selector: '#hidden-apps' })).observation.page
        .matches[0];
      assert.equal(hidden.state.visible, false);
      assert.equal(hidden.state.href, url + 'observation-list?category=apps');
      e = await action('click', { ref: hidden.ref });
      assert.equal(e.failed, true);
      assert.equal(
        e.observation.page.screenshot,
        undefined,
        'errors never trigger automatic images',
      );
      const image = (await action('observe')).observation.page.screenshot;
      assert.equal(image.data, undefined, 'Base64 must not appear in Agent output');
      assert.equal(image.imageReadRequired, true);
      assert.equal(path.dirname(image.path), process.env.BROWSER_REMOTE_OBS_DIR);
      const png = await fs.readFile(image.path);
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const preview = path.join(os.tmpdir(), 'zylos-viewport-recovery.png');
      await fs.writeFile(preview, png);
      measurements.push({
        scenario: 'viewport-200-rows',
        screens,
        rows: seen.size,
        outputBytes,
        elapsedMs: Math.round(performance.now() - started),
        imageBytes: png.length,
        preview,
      });
      await finishLoop(request, '200 rows collected; hidden control correctly rejected');
    },
  );
  await check(
    'viewport observation clips nested scrolling, frames and shadow content without automatic images',
    async () => {
      let request = await askLoop('Viewport: inspect clipped containers');
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        assert.equal(
          request.request.execution.failed,
          false,
          JSON.stringify(request.request.execution),
        );
        return request.request.execution.observation;
      };
      let observation = await action('open', { url: url + 'observation-containers' });
      let text = observation.page.text;
      assert.ok(text.includes('Inner row 1') && !text.includes('Inner row 30'), text);
      assert.ok(text.includes('Visible shadow content'), text);
      assert.ok(text.includes('Frame button'), text);
      assert.equal(
        (text.match(/Frame:.*\/frame/g) || []).length,
        1,
        'offscreen iframe contents are excluded',
      );
      for (const privateText of [
        'HIDDEN_LAYOUT_TEXT',
        'TRANSPARENT_LAYOUT_TEXT',
        'PRIVATE_PASSWORD',
        'PRIVATE_OTP',
      ])
        assert.ok(!text.includes(privateText), privateText);
      const ref = (await action('find', { selector: '#inner' })).page.matches[0].ref;
      observation = await action('scroll', { direction: 'down', pixels: 600, ref });
      text = observation.page.text;
      assert.ok(!text.includes('"Inner row 1"') && text.includes('Inner row 8'), text);
      assert.equal(observation.page.viewport.scrollY, 0, 'only the inner container moved');
      await action('scroll', { direction: 'up' });
      observation = await action('scroll', { direction: 'up' });
      assert.equal(
        observation.page.screenshot,
        undefined,
        'unchanged observations do not trigger images',
      );
      observation = await action('scroll', { direction: 'up' });
      assert.equal(observation.page.screenshot, undefined, 'no consecutive automatic images');
      await finishLoop(request, 'Nested viewport verified');
    },
  );
  await check(
    'delayed lazy rows are retained across screens and incomplete completion is refused',
    async () => {
      const started = performance.now();
      let request = await askLoop('Read all 200 lazy app entries and retain sources');
      const step = async (actions) => {
        await decision(request, { kind: 'actions', actions });
        request = await nextRound(request);
        const e = request.request.execution;
        assert.equal(e.failed, false, JSON.stringify(e));
        return e;
      };
      let e = await step([{ method: 'open', params: { url: url + 'lazy-list' } }]);
      let screens = 0,
        outputBytes = 0;
      const seen = new Set();
      for (;;) {
        const page = e.observation.page;
        assert.equal(page.readiness.status, 'stable', JSON.stringify(page.readiness));
        assert.equal(page.screenshot, undefined);
        const ranks = [...page.text.matchAll(/Lazy App (\d{3})/g)].map((m) => +m[1]);
        assert.ok(ranks.length, page.text);
        ranks.forEach((n) => seen.add(n));
        screens++;
        outputBytes += Buffer.byteLength(JSON.stringify(e));
        const record = {
          method: 'record-findings',
          params: {
            collection: 'US app chart',
            targetCount: 200,
            items: ranks.map((n) => ({
              key: String(n),
              position: n,
              title: `App ${n}`,
              summary: `Revenue USD ${n * 100}; Downloads ${n * 1000}`,
              sourceUrl: url + 'lazy-list',
            })),
          },
        };
        if (seen.size === 200) {
          e = await step([record]);
          break;
        }
        assert.ok(screens < 24, 'bounded scan');
        e = await step([
          record,
          {
            method: 'scroll',
            params: {
              direction: 'down',
              pixels: Math.min(2000, Math.floor(page.viewport.height * 0.85)),
            },
          },
        ]);
        if (screens === 1) {
          await decision(request, { kind: 'done', text: 'Premature completion' });
          request = await nextRound(request);
          assert.ok(request.request.execution.results.some((r) => r.status === 'incomplete'));
          assert.equal(
            request.request.execution.research.collections[0].remaining,
            200 - seen.size,
          );
        }
      }
      assert.deepEqual(e.research.collections[0], {
        name: 'US app chart',
        collected: 200,
        covered: 200,
        targetCount: 200,
        remaining: 0,
      });
      e = await step([
        { method: 'read-findings', params: { collection: 'US app chart', offset: 195, limit: 10 } },
      ]);
      const saved = e.results.find((r) => r.method === 'read-findings').result;
      assert.equal(saved.total, 200);
      assert.equal(saved.nextOffset, null);
      assert.ok(saved.items.some((i) => i.position === 200));
      measurements.push({
        scenario: 'lazy-200-rows',
        rows: seen.size,
        screens,
        elapsedMs: Math.round(performance.now() - started),
        outputBytes,
      });
      await finishLoop(request, 'All 200 entries recorded');
    },
  );
  await check(
    'shared observation waits for async filters and container loading; slow results can be re-observed without replay',
    async () => {
      let request = await askLoop('Observe asynchronous page updates');
      const action = async (method, params = {}) => {
        await decision(request, { kind: 'actions', actions: [{ method, params }] });
        request = await nextRound(request);
        const e = request.request.execution;
        assert.equal(e.failed, false, JSON.stringify(e));
        return e.observation.page;
      };
      let page = await action('open', { url: url + 'async-controls' });
      const filter = (await action('find', { selector: '#filter' })).matches[0].ref;
      page = await action('click', { ref: filter });
      assert.ok(page.text.includes('Filtered results'), page.text);
      assert.equal(page.readiness.status, 'stable');
      const ref = (await action('find', { selector: '#inner' })).matches[0].ref;
      page = await action('scroll', { ref, direction: 'down', pixels: 700 });
      assert.equal(page.viewport.scrollY, 0);
      assert.equal(page.readiness.scroll.height, 640, 'waited for delayed nested rows');
      const nextRef = (await action('find', { selector: '#inner' })).matches[0].ref;
      page = await action('scroll', { ref: nextRef, direction: 'down', pixels: 700 });
      assert.ok(page.text.includes('Nested 8'), page.text);
      const slow = (await action('find', { selector: '#slow' })).matches[0].ref;
      page = await action('click', { ref: slow });
      assert.equal(page.readiness.status, 'loading', JSON.stringify(page.readiness));
      assert.ok(!page.text.includes('Slow results'));
      page = await action('wait-for-page');
      assert.equal(page.readiness.status, 'stable');
      assert.ok(page.text.includes('Slow results'), page.text);
      const info = (await previewPanel('chrome.tabs.query({})')).find(
        (t) => t.url === url + 'async-controls',
      );
      assert.equal(
        await previewPanel(
          `chrome.scripting.executeScript({target:{tabId:${info.id}},world:'MAIN',func:()=>window.filterClicks}).then(r=>r[0].result)`,
        ),
        2,
        'inputs were never replayed',
      );
      const forever = (await action('find', { selector: '#forever' })).matches[0].ref;
      page = await action('click', { ref: forever });
      assert.equal(page.readiness.status, 'loading');
      const pending = decision(request, {
        kind: 'actions',
        actions: [{ method: 'wait-for-page', params: { timeoutMs: 8000 } }],
      });
      await sleep(250);
      await previewPanel(`chrome.runtime.sendMessage({type:'remote-stop'})`);
      await pending;
      assert.equal((await panelState()).task, null, 'stop revoked control during the wait');
    },
  );
  await check(
    'Agent progress descriptions pass through the relay without extra decisions',
    async () => {
      const request = await askLoop('Read the fixture page with a public progress description');
      const summary = '读取资料页面，查找本次任务需要的信息。';
      await decision(request, {
        kind: 'actions',
        actions: [{ method: 'open', params: { url: url + 'next' } }],
        memory: 'Internal task continuation notes',
        summary,
      });
      const next = await nextRound(request);
      const steps = (await panelState()).chat.flatMap((entry) => entry.toolRun?.steps || []);
      assert.equal(steps.filter((step) => step.summary === summary).length, 1);
      await eventually(() =>
        previewPanel(
          `document.querySelector('.tool-activity-context')?.textContent === ${JSON.stringify(summary)}`,
        ),
      );
      assert.equal(
        await previewPanel(
          "document.querySelector('.tool-activity').textContent.includes('Internal task continuation notes')",
        ),
        false,
      );
      assert.equal(next.request.round, request.request.round + 1);
      await finishLoop(next, 'Fixture read complete');
    },
  );
  await check('live Agent activity replaces one line through the actual WebSocket', async () => {
    await workerEval("chrome.storage.local.set({uiLanguage:'zh-CN'})");
    await cdp(
      'Emulation.setDeviceMetricsOverride',
      { width: 360, height: 760, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    const request = await askLoop('Activity fixture: read and analyze without browser control');
    assert.ok(request.activityId);
    const { ActivitySession } = require(path.join(relayRoot, 'src/lib/agent-activity.js'));
    const log = new ActivitySession(relay.activity, 'isolated-agent-fixture', 0, 'codex');
    const emit = (payload) =>
      log.event({ timestamp: new Date().toISOString(), type: 'response_item', payload });
    emit({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: `[Browser] [Activity ${request.activityId}]` }],
    });
    emit({
      type: 'function_call',
      call_id: 'python',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'python3 /private/report.py --key=NEVER_VISIBLE' }),
    });
    relay.activity.flush();
    await eventually(() =>
      previewPanel(
        "document.querySelector('.tool-activity-title')?.textContent === '执行命令 · python3'",
      ),
    );
    assert.equal(await previewPanel("document.querySelectorAll('.tool-activity').length"), 1);
    assert.equal(await previewPanel('document.documentElement.scrollWidth > innerWidth'), false);
    assert.equal(
      await previewPanel(
        "document.querySelector('.tool-activity').getBoundingClientRect().height <= 32",
      ),
      true,
    );
    assert.doesNotMatch(await previewPanel('document.body.textContent'), /NEVER_VISIBLE|report.py/);
    if (process.env.E2E_SCREENSHOT_DIR) {
      await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
      await fs.writeFile(
        path.join(process.env.E2E_SCREENSHOT_DIR, 'agent-activity.png'),
        Buffer.from(data, 'base64'),
      );
    }
    emit({
      type: 'function_call',
      call_id: 'read',
      name: 'Read',
      arguments: JSON.stringify({ file_path: '/private/result.md' }),
    });
    relay.activity.flush();
    await eventually(() =>
      previewPanel("document.querySelector('.tool-activity-title')?.textContent === '读取文件'"),
    );
    assert.equal(await previewPanel("document.querySelectorAll('.tool-activity').length"), 1);
    assert.equal(await previewPanel("document.body.textContent.includes('python3')"), false);
    await workerEval("chrome.storage.local.set({uiLanguage:'en'})");
    await eventually(() =>
      previewPanel(
        "document.querySelector('.tool-activity-title')?.textContent === 'Reading file'",
      ),
    );
    await finishLoop(request, 'Activity fixture finished');
    await eventually(async () => !(await panelState()).agentActivity);
    emit({
      type: 'function_call',
      call_id: 'late',
      name: 'Bash',
      arguments: '{"command":"cat secret"}',
    });
    relay.activity.flush();
    assert.equal((await panelState()).agentActivity, undefined);
    assert.doesNotMatch(
      JSON.stringify(await previewPanel("chrome.storage.local.get('remoteChatLog')")),
      /python3|agent-activity|NEVER_VISIBLE/,
    );
    await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  });
  await check(
    'compact progress stays quiet at sidebar widths and collapses after completion',
    async () => {
      // Render fixture events through the real panel listener in this disposable profile.
      // Keep raw tool failures in the event, so presentation is checked independently.
      await workerEval("chrome.storage.local.set({uiLanguage:'zh-CN'})");
      await cdp(
        'Emulation.setDeviceMetricsOverride',
        { width: 360, height: 760, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      const now = Date.now();
      const state = {
        ...(await panelState()),
        task: null,
        loopActive: true,
        chatBusy: true,
        error: '',
        chat: [
          {
            role: 'user',
            text: '帮我看看当前页面，整理几个适合个人开发者的方向。',
            ts: now - 689000,
          },
          {
            role: 'system',
            text: '',
            ts: now - 680000,
            toolRun: {
              status: 'running',
              startedAt: now - 680000,
              total: 30,
              failed: 1,
              steps: [
                {
                  id: 'open',
                  number: 1,
                  method: 'open',
                  status: 'success',
                  queuedAt: now - 680000,
                },
                {
                  id: 'read',
                  number: 2,
                  method: 'snapshot',
                  status: 'success',
                  queuedAt: now - 679000,
                },
                {
                  id: 'old-click',
                  number: 3,
                  method: 'click',
                  status: 'error',
                  errorCode: 'ELEMENT_ERROR',
                  queuedAt: now - 678000,
                },
                {
                  id: 'click',
                  number: 4,
                  method: 'click',
                  status: 'running',
                  queuedAt: now - 1000,
                },
              ],
            },
          },
        ],
      };
      const update = () =>
        workerEval(
          `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-updated', state })})`,
        );
      const screenshot = async (name) => {
        if (!process.env.E2E_SCREENSHOT_DIR) return;
        await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
        const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, name + '.png'),
          Buffer.from(data, 'base64'),
        );
      };
      const activity = state.chat.pop();
      await update();
      await eventually(() =>
        previewPanel("document.querySelector('.tool-activity-title')?.textContent === '接通中'"),
      );
      assert.equal(await previewPanel("!!document.querySelector('.tool-activity-context')"), false);
      await screenshot('progress-waiting');
      state.chat.push(activity);
      await update();
      await eventually(() =>
        previewPanel(
          "document.querySelector('.tool-activity-title')?.textContent === '正在操作页面'",
        ),
      );
      const compact = await previewPanel(`(() => {
      const el=document.querySelector('.tool-activity');
      return { height:el.getBoundingClientRect().height, border:getComputedStyle(el).borderTopWidth,
        count:document.querySelectorAll('.tool-activity').length, text:el.textContent,
        overflow:document.documentElement.scrollWidth > innerWidth };
    })()`);
      assert.ok(compact.height <= 72, JSON.stringify(compact));
      assert.equal(compact.border, '0px');
      assert.equal(compact.count, 1);
      assert.equal(compact.overflow, false);
      assert.match(compact.text, /正在操作页面/);
      assert.doesNotMatch(compact.text, /ELEMENT_ERROR|失败|成功|snapshot|工具调用/);
      await screenshot('progress-running');
      state.chat[1].toolRun.steps[3].status = 'success';
      state.chat[1].toolRun.steps.push(
        {
          id: 'find',
          number: 5,
          method: 'find',
          status: 'success',
          queuedAt: now - 800,
          summary: '查找榜单筛选条件，确认当前地区。',
        },
        { id: 'fill', number: 6, method: 'fill', status: 'success', queuedAt: now - 700 },
        { id: 'type', number: 7, method: 'type', status: 'success', queuedAt: now - 600 },
        { id: 'confirm', number: 8, method: 'click', status: 'success', queuedAt: now - 500 },
        {
          id: 'scroll',
          number: 9,
          method: 'scroll',
          status: 'running',
          queuedAt: now - 400,
          summary: '继续查看后面的应用，补齐下载量数据。',
        },
      );
      await update();
      await eventually(() =>
        previewPanel(
          "document.querySelector('.tool-activity-title')?.textContent === '正在滚动查看更多内容'",
        ),
      );
      assert.equal(
        await previewPanel("document.querySelector('.tool-activity-title')?.textContent"),
        '正在滚动查看更多内容',
      );
      await screenshot('progress-phase');

      await previewPanel("document.querySelector('.tool-activity-toggle').click()");
      assert.equal(
        await previewPanel("document.querySelector('.tool-activity-body').hidden"),
        false,
      );
      assert.equal(await previewPanel("document.querySelectorAll('.tool-overview li').length"), 7);
      state.loopActive = false;
      state.chatBusy = false;
      state.chat[1].toolRun.steps.at(-1).status = 'success';
      state.chat[1].toolRun.status = 'completed';
      state.chat[1].toolRun.endedAt = now;
      state.chat.push({
        role: 'assistant',
        text: '已整理好当前页面的信息。接下来可以从轻量记录和提醒类应用开始比较。',
        ts: now,
        final: true,
      });
      await update();
      await eventually(() =>
        previewPanel(
          "document.querySelector('.tool-activity-toggle')?.textContent === '用时 11:29'",
        ),
      );
      assert.equal(
        await previewPanel("document.querySelector('.tool-activity-body').hidden"),
        true,
      );
      await screenshot('progress-completed');
      await previewPanel("document.querySelector('.tool-activity-toggle').click()");
      await screenshot('progress-expanded');
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
      await workerEval(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-updated', state: await panelState() })})`,
      );
    },
  );
  await check(
    'welcome mascot rests between loops while examples fit the sidebar and respect reduced motion',
    async () => {
      const initial = await panelState();
      const state = { ...initial, chat: [], task: null, loopActive: false, chatBusy: false };
      await workerEval("chrome.storage.local.set({uiLanguage:'zh-CN'})");
      await workerEval(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-updated', state })})`,
      );
      await cdp(
        'Emulation.setEmulatedMedia',
        {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        },
        sessionId,
      );
      await eventually(() => previewPanel("!!document.querySelector('.welcome-mascot-head')"));
      await previewPanel('document.activeElement.blur()');
      const seek = (time) =>
        previewPanel(`(() => {
        const scene=document.querySelector('.welcome-scene');
        const animations=scene.getAnimations({subtree:true});
        animations.forEach(a => { a.pause(); a.currentTime=${time}; });
        return {count:animations.length,arm:getComputedStyle(scene.querySelector('.welcome-arm-click')).d,
          otherArm:getComputedStyle(scene.querySelector('.welcome-arm-scroll')).d,
          scroll:getComputedStyle(scene.querySelector('.welcome-browser-list')).transform};
      })()`);
      const snapshot = async (name) => {
        if (!process.env.E2E_SCREENSHOT_DIR) return;
        await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
        const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
        await fs.writeFile(
          path.join(process.env.E2E_SCREENSHOT_DIR, name + '.png'),
          Buffer.from(data, 'base64'),
        );
      };
      for (const width of [320, 380]) {
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width, height: 760, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        const start = await seek(0);
        assert.ok(start.count > 0);
        assert.equal(
          await previewPanel("document.querySelectorAll('.welcome-mascot .welcome-arm').length"),
          2,
        );
        assert.equal(await previewPanel("document.querySelector('.welcome-mascot image')"), null);
        await snapshot(`welcome-rest-${width}`);
        await seek(1380);
        await snapshot(`welcome-unroll-${width}`);
        const click = await seek(2160);
        assert.notEqual(click.arm, start.arm, 'the tentacle reaches the browser button');
        await snapshot(`welcome-click-${width}`);
        const scroll = await seek(4200);
        assert.notEqual(
          scroll.scroll,
          start.scroll,
          'browser content moves with the second tentacle',
        );
        await snapshot(`welcome-scroll-${width}`);
        const end = await seek(6000);
        assert.equal(end.arm, start.arm, 'the same arm curls back into its original pose');
        for (const time of [6100, 7500, 8999]) {
          assert.deepEqual(await seek(time), start, 'the scene rests for 3 seconds between loops');
        }
        await snapshot(`welcome-pause-${width}`);
        assert.equal((await seek(11160)).arm, click.arm, 'the next loop repeats the same gesture');
        const fits = await previewPanel(`(() => {
          const scene=document.querySelector('.welcome-scene'), r=scene.getBoundingClientRect();
          const input=document.querySelector('#message').getBoundingClientRect();
          return {hidden:scene.getAttribute('aria-hidden'),overflow:document.documentElement.scrollWidth>innerWidth,
            fits:r.left>=0&&r.right<=innerWidth&&r.bottom<input.top,input:input.bottom<=innerHeight};
        })()`);
        assert.deepEqual(fits, { hidden: 'true', overflow: false, fits: true, input: true });
      }
      for (const language of ['zh-CN', 'en']) {
        await workerEval(`chrome.storage.local.set({uiLanguage:${JSON.stringify(language)}})`);
        await eventually(() =>
          previewPanel(
            `document.querySelector('.starter')?.textContent.includes(${JSON.stringify(language === 'en' ? 'Summarize' : '总结')})`,
          ),
        );
        await cdp(
          'Emulation.setDeviceMetricsOverride',
          { width: 320, height: 760, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );
        const examples = await previewPanel(`(() => {
          const buttons=[...document.querySelectorAll('.starter')];
          return {count:buttons.length, fits:buttons.every(b => {
            const label=b.firstElementChild,r=b.getBoundingClientRect(),t=label.getBoundingClientRect();
            return t.left>=r.left&&t.right<=r.right&&t.bottom<=r.bottom&&label.scrollHeight<=label.clientHeight;
          }), text:buttons.map(b=>b.firstElementChild.textContent)};
        })()`);
        assert.equal(examples.count, 3);
        assert.equal(examples.fits, true);
        const sent = chatMessages.length;
        await previewPanel("document.querySelectorAll('.starter')[2].click()");
        assert.equal(
          await previewPanel("document.querySelector('#message').value"),
          examples.text[2],
        );
        assert.equal(chatMessages.length, sent, 'choosing an example only drafts it');
        await snapshot(`welcome-examples-${language}-320`);
      }
      await previewPanel(
        "document.querySelector('.welcome-scene').getAnimations({subtree:true}).forEach(a=>a.play());document.querySelector('#message').focus()",
      );
      assert.equal(
        await previewPanel(
          "getComputedStyle(document.querySelector('.welcome-arm-click')).animationPlayState",
        ),
        'running',
      );
      await cdp(
        'Emulation.setEmulatedMedia',
        { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] },
        sessionId,
      );
      assert.equal(
        await previewPanel(
          "getComputedStyle(document.querySelector('.welcome-arm-click')).animationName",
        ),
        'none',
      );
      await snapshot('welcome-reduced-motion');
      await cdp('Emulation.setEmulatedMedia', { features: [] }, sessionId);
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
      await workerEval(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-updated', state: initial })})`,
      );
    },
  );
  await check(
    'settings and header stay aligned in narrow Chinese and English sidebars',
    async () => {
      const state = {
        ...(await panelState()),
        chat: [{ role: 'assistant', text: 'A saved reply', ts: Date.now(), final: true }],
      };
      await workerEval(
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'remote-updated', state })})`,
      );
      await eventually(() =>
        previewPanel("!document.querySelector('.clear-chat-button').disabled"),
      );
      await previewPanel("document.querySelector('.settings-button').click()");
      await eventually(() => previewPanel("!!document.querySelector('#settings')"));
      assert.equal(
        await previewPanel("!!document.querySelector('#settings .clear-chat-button')"),
        false,
      );
      assert.equal(await previewPanel("document.querySelector('#access-key').value"), '');
      assert.equal(await previewPanel("document.querySelector('#access-key').type"), 'password');
      for (const language of ['zh-CN', 'en']) {
        await previewPanel(
          `(() => { const select=document.querySelector('#interface-language');select.value=${JSON.stringify(language)};select.dispatchEvent(new Event('change',{bubbles:true})); })()`,
        );
        await eventually(() =>
          previewPanel(`document.documentElement.lang === ${JSON.stringify(language)}`),
        );
        for (const width of [320, 380]) {
          await cdp(
            'Emulation.setDeviceMetricsOverride',
            { width, height: 760, deviceScaleFactor: 1, mobile: false },
            sessionId,
          );
          await previewPanel(
            "document.activeElement.blur(); document.querySelector('#settings').scrollTop=0",
          );
          const layout = await previewPanel(`(() => {
          const main=document.querySelector('#settings'),input=document.querySelector('#relay-url');
          const header=document.querySelector('.sidebar-header'),clear=header.querySelector('.clear-chat-button');
          const boxes=[...main.querySelectorAll('input,select,button')].map(el=>el.getBoundingClientRect());
          return {overflow:document.documentElement.scrollWidth>innerWidth || main.scrollWidth>main.clientWidth,
            fits:boxes.every(box=>box.x>=0 && box.right<=innerWidth), font:getComputedStyle(input).fontSize,
            inputHeight:input.getBoundingClientRect().height, clearInHeader:header.contains(clear),
            scrollable:main.scrollHeight >= main.clientHeight};
        })()`);
          assert.equal(layout.overflow, false, JSON.stringify(layout));
          assert.equal(layout.fits, true, JSON.stringify(layout));
          assert.equal(layout.scrollable, true, JSON.stringify(layout));
          assert.equal(layout.font, '13px');
          assert.equal(layout.inputHeight, 44);
          assert.equal(layout.clearInHeader, true);
          if (process.env.E2E_SCREENSHOT_DIR) {
            await fs.mkdir(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
            const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
            await fs.writeFile(
              path.join(process.env.E2E_SCREENSHOT_DIR, `settings-${language}-${width}.png`),
              Buffer.from(data, 'base64'),
            );
          }
        }
      }
      await previewPanel("document.querySelector('.settings-button').click()");
      await eventually(() => previewPanel("!document.querySelector('#settings')"));
      assert.equal(
        await previewPanel(
          "document.querySelector('.message.assistant').textContent.includes('A saved reply')",
        ),
        true,
      );
      await cdp('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    },
  );
  console.log(
    JSON.stringify(
      { passed: checks.length, checks, measurements, browser: await cdp('Browser.getVersion') },
      null,
      2,
    ),
  );
} finally {
  socket?.close();
  if (browser && browser.exitCode === null) {
    browser.kill('SIGTERM');
    await new Promise((resolve) => {
      browser.once('exit', resolve);
      setTimeout(resolve, 3000).unref();
    });
  }
  relay?.close();
  await new Promise((resolve) => (site ? site.close(resolve) : resolve()));
  await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
