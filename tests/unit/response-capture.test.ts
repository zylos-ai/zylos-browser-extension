// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoundedSink,
  ResponseCapture,
  dispositionName,
  isAttachment,
} from '../../utils/automation/response-capture';
import { exportSpreadsheet } from '../../utils/automation/task-download';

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
          addListener: (fn: typeof listener) => (listener = fn),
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
    const methods = raw.mock.calls.map(([m]) => m);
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
    const methods = raw.mock.calls.map(([m]) => m);
    expect(methods).not.toContain('IO.read');
    expect(methods).toContain('Fetch.failRequest');
    expect(methods.at(-1)).toBe('Fetch.disable');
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
    expect(raw.mock.calls.map(([m]) => m)).toEqual(['Fetch.enable', 'Fetch.disable']);
  });
});
