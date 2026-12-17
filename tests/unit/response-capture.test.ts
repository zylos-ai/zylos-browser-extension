// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoundedSink,
  ClickActivity,
  ResponseCapture,
  STOP_READ_MS,
  dispositionName,
  isAttachment,
} from '../../utils/automation/response-capture';
import { exportSpreadsheet } from '../../utils/automation/task-download';
import { UploadChannel, setUploadChannel, uploadAckSchema } from '../../utils/upload-transport';

const origin = 'https://reports.test';
const csv = 'x,y\n1,2\n';
const attachment = [
  { name: 'Content-Type', value: 'text/csv' },
  { name: 'Content-Disposition', value: 'attachment; filename="q4.csv"' },
];
const paused = (id: string, extra: Record<string, unknown> = {}) => ({
  requestId: id,
  frameId: 'main',
  resourceType: 'Document',
  request: { url: origin + '/export', method: 'POST' },
  responseStatusCode: 200,
  responseHeaders: attachment,
  ...extra,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness(body = csv, chunk = 3, delay = false) {
  const calls: [string, any][] = [];
  let offset = 0;
  const raw = vi.fn(async (method: string, params: any = {}) => {
    calls.push([method, params]);
    if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 's1' };
    if (method === 'IO.read') {
      if (delay) await new Promise((resolve) => setTimeout(resolve, 1));
      const part = body.slice(offset, offset + chunk);
      offset += part.length;
      return { data: btoa(part), base64Encoded: true, eof: offset >= body.length };
    }
    return {};
  });
  const chunks: string[] = [];
  const capture = new ResponseCapture({
    frameId: 'main',
    origin,
    raw,
    allowUrl: () => true,
    windowMs: 1000,
    chunkBytes: chunk,
    sink: () => ({ chunk: (bytes) => void chunks.push(new TextDecoder().decode(bytes)) }),
  });
  return { calls, raw, capture, chunks, methods: () => calls.map(([m]) => m) };
}

describe('attachment detection', () => {
  it('parses attachment filenames strictly', () => {
    expect(dispositionName('attachment; filename="q4 sales.csv"')).toBe('q4 sales.csv');
    expect(dispositionName("attachment; filename*=UTF-8''%E8%AE%A2%E5%8D%95.csv")).toBe('订单.csv');
    expect(dispositionName('attachment; filename="a.csv"; filename*=UTF-8\'\'b.csv')).toBe('b.csv');
    expect(dispositionName('attachment')).toBe('');
    expect(dispositionName('attachment; filename="a.csv"; filename="b.csv"')).toBe('');
    expect(dispositionName("attachment; filename*=UTF-8''bad%E0.csv")).toBe('');
    expect(dispositionName('inline; filename="a.csv"')).toBeNull();
    expect(dispositionName(undefined)).toBeNull();
  });
  it('treats attachments and download types as candidates, pages as not', () => {
    expect(isAttachment(200, attachment)).toBe(true);
    expect(isAttachment(200, [{ name: 'content-type', value: 'application/octet-stream' }])).toBe(
      true,
    );
    expect(isAttachment(200, [{ name: 'content-type', value: 'text/html' }])).toBe(false);
    expect(isAttachment(200, [{ name: 'content-type', value: 'application/pdf' }])).toBe(false);
    expect(isAttachment(302, attachment)).toBe(false);
  });
});

describe('ResponseCapture', () => {
  it('streams an armed main-frame attachment in chunks and never lets the browser save it', async () => {
    const h = harness();
    await h.capture.start();
    expect(h.calls[0]![1].patterns).toEqual([
      { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
    ]);
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1'));
    await vi.waitFor(() => expect(h.capture.result).toBeDefined());
    expect(h.capture.result).toEqual({ name: 'q4.csv', mimeType: 'text/csv', bytes: csv.length });
    expect(h.chunks.join('')).toBe(csv);
    expect(h.chunks.length).toBe(3);
    await h.capture.stop();
    expect(h.methods()).toEqual([
      'Fetch.enable',
      'Fetch.takeResponseBodyAsStream',
      'IO.read',
      'IO.read',
      'IO.read',
      'IO.close',
      'Fetch.failRequest',
      'Fetch.disable',
    ]);
    expect(h.calls.find(([m]) => m === 'Fetch.failRequest')![1]).toEqual({
      requestId: 'r1',
      errorReason: 'Aborted',
    });
  });
  it.each([
    ['ordinary page', { responseHeaders: [{ name: 'content-type', value: 'text/html' }] }],
    ['redirect', { responseStatusCode: 303 }],
  ])('continues a %s immediately', async (_, extra) => {
    const h = harness();
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1', extra));
    await flush();
    expect(h.methods()).toEqual(['Fetch.enable', 'Fetch.continueResponse']);
    expect(h.capture.result).toBeUndefined();
    await h.capture.stop();
  });
  it.each([
    ['subframe', { frameId: 'child' }],
    ['other origin', { request: { url: 'https://other.test/export' } }],
  ])('leaves a %s attachment alone', async (_, extra) => {
    const h = harness();
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1', extra));
    await flush();
    expect(h.methods()).toEqual(['Fetch.enable', 'Fetch.continueResponse']);
    await h.capture.stop();
  });
  it('ignores attachments before the click or after the window', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.capture.start();
      h.capture.event('Fetch.requestPaused', paused('early'));
      h.capture.arm();
      vi.advanceTimersByTime(1001);
      h.capture.event('Fetch.requestPaused', paused('late'));
      await vi.runAllTimersAsync();
      expect(h.methods().filter((m) => m === 'Fetch.continueResponse')).toHaveLength(2);
      expect(h.capture.started).toBe(false);
      await h.capture.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it('fails when two attachments compete, and blocks both', async () => {
    const h = harness('x'.repeat(30), 3);
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1'));
    h.capture.event('Fetch.requestPaused', paused('r2'));
    await vi.waitFor(() =>
      expect(() => h.capture.result).toThrow(
        expect.objectContaining({ code: 'DOWNLOAD_AMBIGUOUS' }),
      ),
    );
    await h.capture.stop();
    const failed = h.calls.filter(([m]) => m === 'Fetch.failRequest').map(([, p]) => p.requestId);
    expect(failed.sort()).toEqual(['r1', 'r2']);
    expect(h.methods()).not.toContain('Fetch.continueResponse');
    expect(h.methods().at(-1)).toBe('Fetch.disable');
  });
  it('a second attachment that arrived before stop() makes the first ambiguous', async () => {
    const h = harness();
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1'));
    await vi.waitFor(() => expect(h.capture.result).toBeDefined());
    h.capture.event('Fetch.requestPaused', paused('r2'));
    await h.capture.stop();
    expect(() => h.capture.result).toThrow(expect.objectContaining({ code: 'DOWNLOAD_AMBIGUOUS' }));
  });
  it('blocks an attachment arriving during stop() without starting a capture', async () => {
    const h = harness();
    let sinks = 0;
    (h.capture as any).options.sink = () => (sinks++, { chunk: () => {} });
    await h.capture.start();
    h.capture.arm();
    const stopping = h.capture.stop();
    h.capture.event('Fetch.requestPaused', paused('r1'));
    await stopping;
    await flush();
    expect(sinks).toBe(0);
    expect(h.methods()).not.toContain('Fetch.takeResponseBodyAsStream');
    expect(h.methods()).not.toContain('Fetch.continueResponse');
  });
  it('rejects a short body against its declared length', async () => {
    const h = harness();
    await h.capture.start();
    h.capture.arm();
    h.capture.event(
      'Fetch.requestPaused',
      paused('r1', {
        responseHeaders: [...attachment, { name: 'Content-Length', value: '999' }],
      }),
    );
    await vi.waitFor(() => expect(() => h.capture.result).toThrow());
    await h.capture.stop();
    expect(h.methods()).toContain('Fetch.failRequest');
  });
  it('does not take an encoded Content-Length as the decoded size', async () => {
    const h = harness();
    const metas: unknown[] = [];
    const sink = (h.capture as any).options.sink;
    (h.capture as any).options.sink = (meta: unknown) => (metas.push(meta), sink(meta));
    await h.capture.start();
    h.capture.arm();
    h.capture.event(
      'Fetch.requestPaused',
      paused('g', {
        responseHeaders: [
          ...attachment,
          { name: 'Content-Encoding', value: 'gzip' },
          { name: 'Content-Length', value: '3' },
        ],
      }),
    );
    for (let i = 0; i < 10; i++) await flush();
    expect(h.capture.result).toMatchObject({ name: 'q4.csv', bytes: csv.length });
    expect(metas[0]).not.toHaveProperty('declaredBytes');
  });
  it('stop aborts an in-progress stream before disabling interception', async () => {
    const h = harness('x'.repeat(3000), 3, true);
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('r1'));
    await vi.waitFor(() => expect(h.methods()).toContain('IO.read'));
    await h.capture.stop();
    const methods = h.methods();
    expect(methods.indexOf('Fetch.failRequest')).toBeLessThan(methods.indexOf('Fetch.disable'));
    expect(methods.filter((m) => m === 'IO.read').length).toBeLessThan(1000);
    expect(() => h.capture.result).toThrow();
  });
  it('stop closes a stalled stream and waits for its read only for a bounded time', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const raw = vi.fn(async (method: string) => {
        calls.push(method);
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 's1' };
        if (method === 'IO.read') return new Promise(() => {});
        return {};
      });
      const capture = new ResponseCapture({
        frameId: 'main',
        origin,
        raw,
        allowUrl: () => true,
        windowMs: 1000,
        sink: () => ({ chunk: () => {} }),
      });
      await capture.start();
      capture.arm();
      capture.event('Fetch.requestPaused', paused('r1'));
      await vi.waitFor(() => expect(calls).toContain('IO.read'));
      let stopped = false;
      const stopping = capture.stop().then(() => (stopped = true));
      await vi.advanceTimersByTimeAsync(STOP_READ_MS - 100);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await stopping;
      expect(calls).toContain('IO.close');
      expect(calls).toContain('Fetch.failRequest');
      expect(calls.indexOf('IO.close')).toBeLessThan(calls.indexOf('Fetch.disable'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('site rules for captured URLs', () => {
  it('leaves a same-origin attachment on a path the site check denies', async () => {
    const h = harness();
    const seen: string[] = [];
    (h.capture as any).options.allowUrl = (url: string) => (
      seen.push(url),
      !url.includes('/billing/')
    );
    await h.capture.start();
    h.capture.arm();
    h.capture.event(
      'Fetch.requestPaused',
      paused('r1', { request: { url: origin + '/billing/invoices/export.csv', method: 'POST' } }),
    );
    await flush();
    expect(seen).toEqual([origin + '/billing/invoices/export.csv']);
    expect(h.methods()).toEqual(['Fetch.enable', 'Fetch.continueResponse']);
    expect(h.capture.started).toBe(false);
    expect(h.capture.result).toBeUndefined();
    await h.capture.stop();
  });
  it('never captures URLs with credentials or a non-HTTP scheme, even same-origin', async () => {
    for (const url of ['https://u:p@reports.test/export', 'blob:https://reports.test/x']) {
      const h = harness();
      await h.capture.start();
      h.capture.arm();
      h.capture.event('Fetch.requestPaused', paused('r1', { request: { url, method: 'GET' } }));
      await flush();
      expect(h.capture.started).toBe(false);
      await h.capture.stop();
    }
  });
});

describe('redirect chains', () => {
  const redirect = (id: string, url: string, location: string, from?: string) =>
    paused(id, {
      request: { url, method: 'GET' },
      responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: location }],
      ...(from ? { redirectedRequestId: from } : {}),
    });
  const zip = (id: string, url: string, from?: string) =>
    paused(id, {
      request: { url, method: 'GET' },
      ...(from ? { redirectedRequestId: from } : {}),
    });
  function chained(allow = (_: string) => true) {
    const h = harness();
    (h.capture as any).options.allowUrl = allow;
    return h;
  }
  it('captures a cross-origin attachment at the end of a chain begun by the click', async () => {
    const h = chained();
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', redirect('r1', origin + '/archive', 'x', undefined));
    h.capture.event('Fetch.requestPaused', redirect('r2', 'https://cdn.test/a', 'y', 'r1'));
    h.capture.event('Fetch.requestPaused', zip('r3', 'https://dl.test/v1.zip', 'r2'));
    await vi.waitFor(() => expect(h.capture.result).toMatchObject({ name: 'q4.csv' }));
    await h.capture.stop();
    expect(
      h.calls.filter(([m]) => m === 'Fetch.continueResponse').map(([, p]) => p.requestId),
    ).toEqual(['r1', 'r2']);
    expect(h.calls.find(([m]) => m === 'Fetch.failRequest')![1].requestId).toBe('r3');
  });
  it.each([
    ['an unrelated cross-origin attachment', [zip('r1', 'https://dl.test/v1.zip')]],
    [
      'a chain begun on another origin',
      [redirect('r1', 'https://other.test/a', 'x'), zip('r2', 'https://dl.test/v1.zip', 'r1')],
    ],
    [
      'a chain from an unknown request',
      [redirect('r1', origin + '/a', 'x'), zip('r2', 'https://dl.test/v1.zip', 'r9')],
    ],
    [
      'a chain in a subframe',
      [
        { ...redirect('r1', origin + '/a', 'x'), frameId: 'child' },
        zip('r2', 'https://dl.test/v1.zip', 'r1'),
      ],
    ],
    [
      'a target with credentials',
      [redirect('r1', origin + '/a', 'x'), zip('r2', 'https://u:p@dl.test/v1.zip', 'r1')],
    ],
  ])('leaves %s to the browser', async (_, events) => {
    const h = chained();
    await h.capture.start();
    h.capture.arm();
    for (const e of events) h.capture.event('Fetch.requestPaused', e);
    await flush();
    await flush();
    expect(h.capture.started).toBe(false);
    expect(h.methods()).not.toContain('Fetch.failRequest');
    await h.capture.stop();
  });
  it('requires the final URL to pass the site check', async () => {
    const seen: string[] = [];
    const h = chained((url) => {
      seen.push(url);
      return false;
    });
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', redirect('r1', origin + '/a', 'x'));
    h.capture.event('Fetch.requestPaused', zip('r2', 'https://dl.test/v1.zip', 'r1'));
    await flush();
    await flush();
    expect(seen).toContain('https://dl.test/v1.zip');
    expect(h.capture.started).toBe(false);
    await h.capture.stop();
  });
  const deny = (url: string) => !url.includes('/billing/');
  it.each([
    [
      'a denied start redirected to an allowed CDN',
      [
        redirect('r1', origin + '/billing/invoices/42/download', 'x'),
        zip('r2', 'https://cdn.test/inv42.pdf', 'r1'),
      ],
    ],
    [
      'a denied start redirected to an allowed same-origin path',
      [
        redirect('r1', origin + '/billing/invoices/42/download', 'x'),
        zip('r2', origin + '/files/inv42.csv', 'r1'),
      ],
    ],
    [
      'a chain with a denied middle hop',
      [
        redirect('r1', origin + '/go', 'x'),
        redirect('r2', origin + '/billing/sign', 'y', 'r1'),
        zip('r3', 'https://cdn.test/inv42.pdf', 'r2'),
      ],
    ],
  ])('does not capture %s', async (_, events) => {
    const h = chained(deny);
    await h.capture.start();
    h.capture.arm();
    for (const e of events) h.capture.event('Fetch.requestPaused', e);
    await flush();
    await flush();
    expect(h.capture.started).toBe(false);
    expect(h.methods()).not.toContain('Fetch.failRequest');
    expect(h.methods()).not.toContain('Fetch.takeResponseBodyAsStream');
    await h.capture.stop();
  });
  it('still captures when every hop passes the site check', async () => {
    const h = chained(deny);
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', redirect('r1', origin + '/go', 'x'));
    h.capture.event('Fetch.requestPaused', zip('r2', 'https://cdn.test/a.zip', 'r1'));
    await vi.waitFor(() => expect(h.capture.result).toBeDefined());
    await h.capture.stop();
  });
  it('ignores redirects that happened before the click', async () => {
    const h = chained();
    await h.capture.start();
    h.capture.event('Fetch.requestPaused', redirect('r1', origin + '/a', 'x'));
    await flush();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', zip('r2', 'https://dl.test/v1.zip', 'r1'));
    await flush();
    await flush();
    expect(h.capture.started).toBe(false);
    await h.capture.stop();
  });
});

describe('navigation kept in this tab', () => {
  const html = [{ name: 'Content-Type', value: 'text/html' }];
  function kept(answer: boolean) {
    const h = harness();
    (h.capture as any).options.keptInTab = () => answer;
    return h;
  }
  it('aborts a non-file response of a kept navigation so the page stays', async () => {
    const h = kept(true);
    await h.capture.start();
    h.capture.arm();
    h.capture.event('Fetch.requestPaused', paused('p', { responseHeaders: html }));
    await flush();
    await flush();
    expect(h.capture.notFile).toBe(true);
    expect(h.calls.find(([m]) => m === 'Fetch.failRequest')?.[1]).toEqual({
      requestId: 'p',
      errorReason: 'Aborted',
    });
    expect(h.methods()).not.toContain('Fetch.continueResponse');
  });
  it('also aborts error responses and failed loads, but follows redirects', async () => {
    const h = kept(true);
    await h.capture.start();
    h.capture.arm();
    h.capture.event(
      'Fetch.requestPaused',
      paused('r', {
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: '/next' }],
      }),
    );
    h.capture.event(
      'Fetch.requestPaused',
      paused('e', { responseStatusCode: 500, responseHeaders: html }),
    );
    h.capture.event('Fetch.requestPaused', paused('n', { responseErrorReason: 'Failed' }));
    for (let i = 0; i < 5; i++) await flush();
    const byId = Object.fromEntries(h.calls.map(([m, p]) => [p.requestId, m]));
    expect(byId).toMatchObject({
      r: 'Fetch.continueResponse',
      e: 'Fetch.failRequest',
      n: 'Fetch.failRequest',
    });
  });
  it('captures a kept attachment as usual and leaves other navigations alone', async () => {
    const yes = kept(true);
    await yes.capture.start();
    yes.capture.arm();
    yes.capture.event('Fetch.requestPaused', paused('a'));
    for (let i = 0; i < 10; i++) await flush();
    expect(yes.capture.result).toMatchObject({ name: 'q4.csv', bytes: csv.length });
    expect(yes.capture.notFile).toBe(false);
    const no = kept(false);
    await no.capture.start();
    no.capture.arm();
    no.capture.event('Fetch.requestPaused', paused('p', { responseHeaders: html }));
    await flush();
    await flush();
    expect(no.capture.notFile).toBe(false);
    expect(no.methods()).toContain('Fetch.continueResponse');
  });
  it('ignores responses before the click', async () => {
    const h = kept(true);
    await h.capture.start();
    h.capture.event('Fetch.requestPaused', paused('early', { responseHeaders: html }));
    await flush();
    await flush();
    expect(h.capture.notFile).toBe(false);
    expect(h.methods()).toContain('Fetch.continueResponse');
  });
});

describe('ClickActivity', () => {
  it('tracks requests started after the click until they end', () => {
    let now = 0;
    const a = new ClickActivity(() => now);
    a.event('Network.requestWillBeSent', { requestId: 'before', type: 'XHR' });
    a.arm();
    expect(a.seen).toBe(false);
    now = 100;
    a.event('Network.requestWillBeSent', { requestId: 'ws', type: 'WebSocket' });
    expect(a.pending).toBe(false);
    a.event('Network.requestWillBeSent', { requestId: 'x', type: 'Document' });
    a.event('Network.loadingFinished', { requestId: 'before' });
    expect(a.pending).toBe(true);
    expect(a.idleMs()).toBe(0);
    now = 400;
    a.event('Network.loadingFailed', { requestId: 'x' });
    now = 1400;
    expect(a.seen).toBe(true);
    expect(a.pending).toBe(false);
    expect(a.idleMs()).toBe(1000);
  });
});

describe('BoundedSink', () => {
  it('keeps at most the limit and only counts beyond it', () => {
    const sink = new BoundedSink(4);
    sink.chunk(new Uint8Array([65, 66]));
    expect(sink.base64()).toBe(btoa('AB'));
    sink.chunk(new Uint8Array([67, 68, 69]));
    expect(sink.overflow).toBe(true);
    expect(sink.bytes).toBe(5);
    expect(sink.base64()).toBeUndefined();
  });
});

describe('button export over the network', () => {
  afterEach(() => vi.unstubAllGlobals());
  function setup(headers = attachment, body = csv) {
    let listener: (source: object, method: string, params: object) => void = () => {};
    vi.stubGlobal('chrome', {
      debugger: {
        onEvent: {
          addListener: (fn: typeof listener) => {
            listener = fn;
            (globalThis as any).__emit = (method: string, params: object) =>
              fn({ tabId: 7 }, method, params);
          },
          removeListener: vi.fn(),
        },
      },
    });
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (params?.objectId === 'element') return { result: { objectId: 'handle' } };
      return { result: {} };
    });
    let read = false;
    const raw = vi.fn(async (method: string) => {
      if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 's' };
      if (method === 'IO.read') {
        const first = !read;
        read = true;
        return { data: first ? btoa(body) : '', base64Encoded: true, eof: true };
      }
      return {};
    });
    const click = vi.fn(async () => {
      listener({ tabId: 7, sessionId: 'child' }, 'Fetch.requestPaused', paused('x'));
      listener({ tabId: 7 }, 'Fetch.requestPaused', paused('r1', { responseHeaders: headers }));
    });
    return { send, raw, click };
  }
  it('does not deliver a same-origin export from a path the site rules deny', async () => {
    const { send, raw } = setup();
    const click = vi.fn(async () => {
      (globalThis as any).__emit(
        'Fetch.requestPaused',
        paused('r1', { request: { url: origin + '/billing/invoices/export.csv', method: 'POST' } }),
      );
    });
    await expect(
      exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        click,
        () => {},
        raw,
      ),
    ).rejects.toHaveProperty('code');
    const methods = raw.mock.calls.map(([m]) => m);
    expect(methods).not.toContain('Fetch.takeResponseBodyAsStream');
    expect(methods).toContain('Fetch.continueResponse');
  }, 30_000);
  it('delivers nothing when a second attachment follows the first', async () => {
    const { send, raw, click } = setup();
    const inner = raw.getMockImplementation()!;
    raw.mockImplementation(async (method: string) => {
      const out = await inner(method);
      if (method === 'IO.close') (globalThis as any).__emit('Fetch.requestPaused', paused('r2'));
      return out;
    });
    await expect(
      exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        click,
        () => {},
        raw,
      ),
    ).rejects.toHaveProperty('code', 'DOWNLOAD_UNAVAILABLE');
  });
  it('delivers the page’s own attachment response without replaying it', async () => {
    const { send, raw, click } = setup();
    const result = await exportSpreadsheet(
      'button',
      7,
      'main',
      origin + '/page',
      'element',
      send,
      click,
      () => {},
      raw,
    );
    expect(result).toMatchObject({
      downloaded: true,
      file: { name: 'q4.csv', bytes: csv.length, data: btoa(csv), mimeType: 'text/csv' },
    });
    const methods = raw.mock.calls.map(([m]) => m).filter((m) => m.startsWith('Fetch.'));
    expect(methods[0]).toBe('Fetch.enable');
    expect(methods).toContain('Fetch.failRequest');
    expect(methods.at(-1)).toBe('Fetch.disable');
    expect(click).toHaveBeenCalledOnce();
  });
  it('reports an oversized declared attachment by size without reading it', async () => {
    const { send, raw, click } = setup([
      ...attachment,
      { name: 'Content-Length', value: '104857600' },
    ]);
    await expect(
      exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        click,
        () => {},
        raw,
      ),
    ).rejects.toMatchObject({
      code: 'DOWNLOAD_TOO_LARGE',
      message: expect.stringContaining('104857600 bytes'),
    });
    const methods = raw.mock.calls.map(([m]) => m).filter((m) => m.startsWith('Fetch.'));
    expect(methods).not.toContain('IO.read');
    expect(methods).toContain('Fetch.failRequest');
    expect(methods.at(-1)).toBe('Fetch.disable');
  });
  it('reports an undeclared size over the limit without a byte count', async () => {
    const limits = { maxBytes: 4, chunkBytes: 4, window: 2 };
    let channel!: UploadChannel;
    const reply = (ack: object) =>
      setTimeout(() => channel.frame(uploadAckSchema.parse({ type: 'upload-ack', ...ack })), 1);
    channel = new UploadChannel((frame: any) => {
      if (frame.type === 'upload-start')
        reply({ ref: frame.ref, state: 'started', uploadId: 'u'.repeat(32), ...limits });
      if (frame.type === 'upload-chunk')
        reply({ uploadId: frame.uploadId, state: 'failed', code: 'UPLOAD_TOO_LARGE' });
      return true;
    }, limits);
    setUploadChannel(channel);
    try {
      const { send, raw, click } = setup(attachment, 'x'.repeat(10));
      await expect(
        exportSpreadsheet(
          'button',
          7,
          'main',
          origin + '/page',
          'element',
          send,
          click,
          () => {},
          raw,
        ),
      ).rejects.toMatchObject({
        code: 'DOWNLOAD_TOO_LARGE',
        message: expect.stringContaining('is larger than the 4-byte delivery limit'),
      });
    } finally {
      setUploadChannel(undefined);
    }
  });
  it('ends a stalled stream even while the page status call never returns', async () => {
    // A held navigation response can leave calls into the page pending, and a
    // stalled server leaves IO.read pending; the loop must still end on its own.
    vi.useFakeTimers();
    const limits = { maxBytes: 600_000_000, chunkBytes: 1_000_000, window: 2 };
    let channel!: UploadChannel;
    channel = new UploadChannel((frame: any) => {
      if (frame.type === 'upload-start')
        setTimeout(
          () =>
            channel.frame(
              uploadAckSchema.parse({
                type: 'upload-ack',
                ref: frame.ref,
                state: 'started',
                uploadId: 'u'.repeat(32),
                ...limits,
              }),
            ),
          1,
        );
      return true;
    }, limits);
    setUploadChannel(channel);
    try {
      const { raw, click } = setup();
      const pageCalls: string[] = [];
      const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (params?.objectId === 'element') return { result: { objectId: 'handle' } };
        const op = (params?.arguments as { value: unknown }[] | undefined)?.[0]?.value;
        if (op === 'status') {
          pageCalls.push('status');
          return new Promise(() => {});
        }
        return { result: {} };
      });
      raw.mockImplementation(async (method: string) => {
        if (method === 'Fetch.takeResponseBodyAsStream') return { stream: 's' };
        if (method === 'IO.read') return new Promise(() => {});
        return {};
      });
      const task = exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        click,
        () => {},
        raw,
      );
      let settled = false;
      task.catch(() => {}).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(55_000);
      expect(settled).toBe(false);
      const outcome = expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_UNAVAILABLE' });
      await vi.advanceTimersByTimeAsync(11_000);
      await outcome;
      expect(pageCalls).toEqual(['status']);
      const methods = raw.mock.calls.map(([m]) => m);
      expect(methods).toContain('IO.close');
      expect(methods).toContain('Fetch.disable');
    } finally {
      setUploadChannel(undefined);
      vi.useRealTimers();
    }
  });
  it('fails early when the click starts no request, attachment or page file', async () => {
    vi.useFakeTimers();
    try {
      const { send, raw } = setup();
      const task = exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        async () => {},
        () => {},
        raw,
      );
      const outcome = expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_NOT_STARTED' });
      await vi.advanceTimersByTimeAsync(6_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps waiting while a request started by the click is pending', async () => {
    vi.useFakeTimers();
    try {
      const { send, raw } = setup();
      const emit = (method: string, params: object) => (globalThis as any).__emit(method, params);
      const task = exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        async () => emit('Network.requestWillBeSent', { requestId: 'slow', type: 'Document' }),
        () => {},
        raw,
      );
      let settled = false;
      task.catch(() => {}).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      emit('Network.loadingFailed', { requestId: 'slow' });
      const outcome = expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_NOT_STARTED' });
      await vi.advanceTimersByTimeAsync(21_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });
  it('ends with DOWNLOAD_NEW_TAB and closes a still-blank tab opened by the click', async () => {
    vi.useFakeTimers();
    try {
      const { send, raw } = setup();
      const removed: number[] = [];
      let created: (tab: object) => void = () => {};
      (globalThis as any).chrome.tabs = {
        onCreated: { addListener: (fn: any) => (created = fn), removeListener: vi.fn() },
        get: async (id: number) => ({ id, openerTabId: 7, url: '' }),
        remove: async (id: number) => void removed.push(id),
      };
      const task = exportSpreadsheet(
        'button',
        7,
        'main',
        origin + '/page',
        'element',
        send,
        async () => {
          created({ id: 99, openerTabId: 8 });
          created({ id: 42, openerTabId: 7 });
        },
        () => {},
        raw,
      );
      const outcome = expect(task).rejects.toMatchObject({
        code: 'DOWNLOAD_NEW_TAB',
        message: expect.stringContaining('was closed'),
      });
      await vi.advanceTimersByTimeAsync(1_500);
      await outcome;
      expect(removed).toEqual([42]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('ends with DOWNLOAD_NOT_FILE when a kept new-tab result is a page', async () => {
    const { send, raw } = setup();
    let kept: { name: string; token: string } | undefined;
    send.mockImplementation(async (_method: string, params?: Record<string, unknown>) => {
      if (params?.objectId === 'element') {
        kept = (params.arguments as { value: any }[])[4]!.value;
        return { result: { objectId: 'handle' } };
      }
      return { result: {} };
    });
    const page = [{ name: 'Content-Type', value: 'text/html' }];
    const task = exportSpreadsheet(
      'button',
      7,
      'main',
      origin + '/page',
      'element',
      send,
      async () => {
        const fire = (globalThis as any).__emit;
        // A forged report (wrong token) is ignored: the first page continues.
        fire('Runtime.bindingCalled', { name: kept!.name, payload: 'forged' });
        fire('Fetch.requestPaused', paused('a', { responseHeaders: page }));
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The page reports the kept navigation before its response arrives.
        fire('Runtime.bindingCalled', { name: kept!.name, payload: kept!.token });
        fire('Fetch.requestPaused', paused('p', { responseHeaders: page }));
      },
      () => {},
      raw,
    );
    await expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_NOT_FILE' });
    expect(kept!.name).toMatch(/^__coco_[0-9a-f]{32}$/);
    expect(kept!.token).toMatch(/^[0-9a-f]{32}$/);
    const calls = raw.mock.calls as unknown as [string, any][];
    const byId = Object.fromEntries(
      calls.filter(([, p]) => p?.requestId).map(([m, p]) => [p.requestId, m]),
    );
    expect(byId).toEqual({ a: 'Fetch.continueResponse', p: 'Fetch.failRequest' });
    expect(calls[0]).toEqual(['Runtime.addBinding', { name: kept!.name }]);
    expect(calls.at(-1)).toEqual(['Runtime.removeBinding', { name: kept!.name }]);
    expect(calls.map(([m]) => m)).toContain('Fetch.disable');
  });
  it('disables interception when the command is stopped while waiting', async () => {
    const { send, raw } = setup();
    let stopped = false;
    const task = exportSpreadsheet(
      'button',
      7,
      'main',
      origin + '/page',
      'element',
      send,
      async () => void (stopped = true),
      () => {
        if (stopped) throw Object.assign(new Error('stop'), { code: 'STOPPED' });
      },
      raw,
    );
    await expect(task).rejects.toMatchObject({ code: 'STOPPED' });
    expect(raw.mock.calls.map(([m]) => m)).toEqual([
      'Runtime.addBinding',
      'Fetch.enable',
      'Fetch.disable',
      'Runtime.removeBinding',
    ]);
  });
});
