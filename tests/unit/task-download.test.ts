// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearPasswordSecrets, rememberPasswordSecret } from '../../utils/otp-secrets';
import { decisionSchema } from '../../utils/browser-loop';
import {
  DownloadReceipt,
  downloadFile,
  exportSpreadsheet,
  EXPORT_BYTES,
} from '../../utils/automation/task-download';

const origin = 'https://reports.test';
const frameId = 'page';
const url = 'blob:' + origin + '/1234';
const csv = 'x,y\n1,2\n';
const details = { guid: 'one', url, frameId, suggestedFilename: 'report.csv' };
const completion = {
  guid: 'one',
  receivedBytes: csv.length,
  totalBytes: csv.length,
  state: 'completed',
};
const start = 'Page.downloadWillBegin',
  progress = 'Page.downloadProgress';
const receipt = { name: details.suggestedFilename, url, guid: 'one', bytes: csv.length };
afterEach(() => vi.unstubAllGlobals());

describe('task spreadsheet export', () => {
  it('requires one ref-only action and explicit mode', () => {
    const params = { ref: '@1a2b3c4d-e1', mode: 'button' };
    const action = { method: 'download-file', params };
    const valid = (actions: unknown[]) =>
      decisionSchema.safeParse({ kind: 'actions', actions }).success;
    expect(valid([action])).toBe(true);
    for (const bad of [
      { url },
      { ref: params.ref },
      { ...params, path: '/tmp/a' },
      { ...params, x: 1 },
      { ...params, url },
    ]) {
      expect(valid([{ ...action, params: bad }])).toBe(false);
    }
    expect(valid([{ method: 'fill', params: { ref: params.ref, text: 'X' } }, action])).toBe(false);
  });
  it('accepts only the matching completed GUID and exact byte count', () => {
    const capture = new DownloadReceipt(frameId, origin);
    capture.event(start, details);
    capture.event(progress, { ...completion, guid: 'unrelated' });
    expect(capture.result).toBeUndefined();
    capture.event(progress, completion);
    expect(capture.result).toEqual(receipt);
    expect(downloadFile(receipt, btoa(csv))).toMatchObject({
      name: 'report.csv',
      bytes: csv.length,
      type: 'file',
      mimeType: 'text/csv',
    });
  });
  it('withholds ambiguous, cross-frame, foreign, redirected or incomplete downloads', () => {
    for (const [method, params] of [
      [start, details],
      [progress, { ...completion, state: 'canceled' }],
      [progress, { ...completion, totalBytes: 500 }],
      [progress, { ...completion, receivedBytes: EXPORT_BYTES + 1 }],
    ] as const) {
      const capture = new DownloadReceipt(frameId, origin);
      capture.event(start, details);
      capture.event(method, params);
      expect(() => capture.result).toThrow();
    }
    for (const changed of [
      { frameId: 'embedded' },
      { url: origin + '/sales.csv' },
      { url: 'blob:' + origin + '.evil/example' },
    ]) {
      const capture = new DownloadReceipt(frameId, origin);
      capture.event(start, { ...details, ...changed });
      expect(() => capture.result).toThrow();
    }
  });
  it('checks encoding, filenames, signatures, declared sizes and common credential patterns', () => {
    for (const name of ['../sales.csv', 'sales.exe', 'a\u202e.csv', 'a.xls', 'a.xlsx'])
      expect(() => downloadFile({ ...receipt, name }, btoa(csv))).toThrow();
    for (const value of [
      '<html>sign in</html>',
      '\x00',
      'Bearer secret',
      'token=private',
      '%PDF',
      'PK\x03\x04',
    ])
      expect(() => downloadFile({ ...receipt, bytes: value.length }, btoa(value))).toThrow();
    expect(() => downloadFile({ ...receipt, bytes: 7 }, btoa(csv))).toThrow();
    expect(() => downloadFile({ ...receipt, bytes: 1 }, 'YR==')).toThrow();
  });
  it('withholds recent credentials and disguised archives', () => {
    rememberPasswordSecret('B-12345');
    try {
      const data = 'name,value\nX,B-12345';
      expect(() => downloadFile({ ...receipt, bytes: data.length }, btoa(data))).toThrow();
      const zip = 'PK\x03\x04other file';
      expect(() =>
        downloadFile({ ...receipt, name: 'other.xlsx', bytes: zip.length }, btoa(zip)),
      ).toThrow();
    } finally {
      clearPasswordSecrets();
    }
  });
  it.each(['valid', 'unrelated', 'revoked', 'second'])(
    'guards delivery and removes the observer (%s)',
    async (scenario) => {
      let listener: (source: object, method: string, params: object) => void;
      const removeListener = vi.fn();
      vi.stubGlobal('chrome', {
        debugger: {
          onEvent: { addListener: (fn: typeof listener) => (listener = fn), removeListener },
        },
      });
      const operations: string[] = [];
      let revoked = false;
      const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.releaseObject') return {};
        if (params?.objectId === 'element') return { result: { objectId: 'handle' } };
        const op = (params?.arguments as { value: string }[])[0]!.value;
        operations.push(op);
        if (op === 'source')
          return { result: { value: scenario === 'unrelated' ? 'blob:unrelated' : url } };
        if (op === 'read') {
          if (scenario === 'revoked') revoked = true;
          if (scenario === 'second') listener({ tabId: 7 }, start, details);
          return { result: { value: btoa(csv) } };
        }
        return {};
      });
      const click = vi.fn(async () => {
        listener({ tabId: 5 }, start, details);
        listener({ tabId: 7, sessionId: 'child' }, start, details);
        listener({ tabId: 7 }, start, details);
        listener({ tabId: 7 }, progress, completion);
      });
      const task = exportSpreadsheet('button', 7, frameId, origin, 'element', send, click, () => {
        if (revoked) throw new Error('revoked');
      });
      if (scenario === 'valid')
        await expect(task).resolves.toMatchObject({ downloaded: true, file: { data: btoa(csv) } });
      else await expect(task).rejects.toThrow();
      expect(click).toHaveBeenCalledTimes(1);
      expect(removeListener).toHaveBeenCalledOnce();
      expect(operations.at(-1)).toBe('discard');
      if (scenario === 'unrelated') expect(operations).not.toContain('read');
      expect(JSON.stringify(send.mock.calls)).not.toContain(url);
    },
  );
});
