// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportSpreadsheet } from '../../utils/automation/task-download';

const origin = 'https://reports.test';
afterEach(() => vi.unstubAllGlobals());

// A page-built Blob/data URL download after an await: the page reports it via
// 'status' and hands it over in bounded 'chunk' reads; the browser saves nothing.
function harness(status: unknown, body = '', onChunk?: () => void) {
  let listener: (source: object, method: string, params: object) => void = () => {};
  vi.stubGlobal('chrome', {
    debugger: {
      onEvent: {
        addListener: (fn: typeof listener) => (listener = fn),
        removeListener: vi.fn(),
      },
    },
  });
  const ops: [string, unknown][] = [];
  let polls = 0;
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Runtime.releaseObject') return {};
    if (params?.objectId === 'element') return { result: { objectId: 'handle' } };
    const [op, offset] = (params?.arguments as { value: unknown }[]).map((a) => a.value);
    ops.push([op as string, offset]);
    // Nothing for the first polls: the download starts after an await.
    if (op === 'status') return { result: { value: ++polls > 2 ? status : null } };
    if (op === 'chunk') {
      onChunk?.();
      const part = body.slice(offset as number, (offset as number) + 786432);
      return { result: { value: part ? btoa(part) : null } };
    }
    return {};
  });
  const task = exportSpreadsheet(
    'button',
    7,
    'page',
    origin,
    'element',
    send,
    async () => {},
    () => {},
  );
  return { task, ops, emit: (m: string, p: object) => listener({ tabId: 7 }, m, p) };
}

describe('page-built export capture', () => {
  it('reads a multi-chunk file from the page and delivers it', async () => {
    const body = 'id,value\n'.padEnd(2_000_000, 'x\n');
    const { task, ops } = harness({ state: 'ready', name: 'report.csv', bytes: body.length }, body);
    const result = (await task) as unknown as { file: { name: string; data: string } };
    expect(result.file.name).toBe('report.csv');
    expect(atob(result.file.data)).toBe(body);
    const chunks = ops.filter(([op]) => op === 'chunk').map(([, offset]) => offset);
    expect(chunks).toEqual([0, 786432, 1572864]);
    expect(ops.at(-1)![0]).toBe('discard');
  });
  it('reports an oversized page file by size without reading it', async () => {
    const { task, ops } = harness({ state: 'tooLarge', name: 'big.csv', bytes: 9_000_000 });
    await expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
    expect(ops.some(([op]) => op === 'chunk')).toBe(false);
  });
  it('refuses ambiguous or invalid page downloads', async () => {
    const { task, ops } = harness({ state: 'invalid' });
    await expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_UNAVAILABLE' });
    expect(ops.some(([op]) => op === 'chunk')).toBe(false);
  });
  it('refuses when a short read or a browser download competes', async () => {
    const short = harness({ state: 'ready', name: 'a.csv', bytes: 10 }, 'abc');
    await expect(short.task).rejects.toMatchObject({ code: 'DOWNLOAD_UNAVAILABLE' });
    const body = 'a,b\n1,2\n';
    let raced: ReturnType<typeof harness>;
    raced = harness({ state: 'ready', name: 'a.csv', bytes: body.length }, body, () => {
      const url = 'blob:' + origin + '/1';
      raced.emit('Page.downloadWillBegin', {
        guid: 'g',
        url,
        frameId: 'page',
        suggestedFilename: 'b.csv',
      });
      raced.emit('Page.downloadProgress', {
        guid: 'g',
        receivedBytes: 3,
        totalBytes: 3,
        state: 'completed',
      });
    });
    await expect(raced.task).rejects.toThrow();
  });
});
