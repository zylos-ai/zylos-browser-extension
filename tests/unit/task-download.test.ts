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

describe('task file download', () => {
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
  it('accepts any file type, including extensionless names', () => {
    const pdf = '%PDF-1.7 report';
    expect(
      downloadFile({ ...receipt, name: 'report.pdf', bytes: pdf.length }, btoa(pdf)),
    ).toMatchObject({
      name: 'report.pdf',
      mimeType: 'application/pdf',
    });
    const blob = 'PK\x03\x04\x00binary';
    expect(
      downloadFile({ ...receipt, name: 'export', bytes: blob.length }, btoa(blob)),
    ).toMatchObject({
      name: 'export',
      mimeType: 'application/octet-stream',
    });
    expect(downloadFile({ ...receipt, name: 'chart.png', bytes: 3 }, btoa('PNG'))).toMatchObject({
      mimeType: 'application/octet-stream',
    });
    expect(downloadFile({ ...receipt, name: 'data.xlsx' }, btoa(csv))).toMatchObject({
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  });
  it('checks encoding, filenames, declared sizes and common credential patterns', () => {
    for (const name of [
      '../sales.csv',
      'a\\b.pdf',
      'a\u202e.csv',
      'a\x07.txt',
      '.',
      '..',
      'x'.repeat(121),
      '',
    ])
      expect(() => downloadFile({ ...receipt, name }, btoa(csv))).toThrow();
    for (const value of ['Bearer secret', 'token=private'])
      expect(() => downloadFile({ ...receipt, bytes: value.length }, btoa(value))).toThrow();
    expect(() => downloadFile({ ...receipt, bytes: 7 }, btoa(csv))).toThrow();
    expect(() => downloadFile({ ...receipt, bytes: 1 }, 'YR==')).toThrow();
  });
  it('delivers files up to the pipeline limit and reports larger ones by name and size', () => {
    expect(EXPORT_BYTES).toBe(5_250_000);
    const max = 'A'.repeat((EXPORT_BYTES / 3) * 4);
    expect(downloadFile({ ...receipt, name: 'big.bin', bytes: EXPORT_BYTES }, max)).toMatchObject({
      bytes: EXPORT_BYTES,
    });
    const big = EXPORT_BYTES + 1;
    let error: any;
    try {
      downloadFile({ ...receipt, name: 'big.pdf', bytes: big }, 'A'.repeat(Math.ceil(big / 3) * 4));
    } catch (e) {
      error = e;
    }
    expect(error.code).toBe('DOWNLOAD_TOO_LARGE');
    expect(error.message).toContain('"big.pdf" is 5250001 bytes');
    const capture = new DownloadReceipt(frameId, origin);
    capture.event(start, details);
    capture.event(progress, {
      ...completion,
      state: 'inProgress',
      receivedBytes: big,
      totalBytes: 0,
    });
    expect(capture.result).toBeUndefined();
    capture.event(progress, { ...completion, receivedBytes: 60_000_000, totalBytes: 60_000_000 });
    expect(() => capture.result).toThrow(
      expect.objectContaining({
        code: 'DOWNLOAD_TOO_LARGE',
        message: expect.stringContaining('60000000'),
      }),
    );
  });
  it('withholds recent credentials', () => {
    rememberPasswordSecret('B-12345');
    try {
      const data = 'name,value\nX,B-12345';
      expect(() => downloadFile({ ...receipt, bytes: data.length }, btoa(data))).toThrow();
    } finally {
      clearPasswordSecrets();
    }
  });
  it.each(['valid', 'unrelated', 'revoked', 'second', 'oversize'])(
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
        listener(
          { tabId: 7 },
          progress,
          scenario === 'oversize'
            ? { ...completion, receivedBytes: 60_000_000, totalBytes: 60_000_000 }
            : completion,
        );
      });
      const task = exportSpreadsheet('button', 7, frameId, origin, 'element', send, click, () => {
        if (revoked) throw new Error('revoked');
      });
      if (scenario === 'valid')
        await expect(task).resolves.toMatchObject({ downloaded: true, file: { data: btoa(csv) } });
      else if (scenario === 'oversize')
        await expect(task).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
      else await expect(task).rejects.toThrow();
      expect(click).toHaveBeenCalledTimes(1);
      expect(removeListener).toHaveBeenCalledOnce();
      expect(operations.at(-1)).toBe('discard');
      if (['unrelated', 'oversize'].includes(scenario)) expect(operations).not.toContain('read');
      expect(JSON.stringify(send.mock.calls)).not.toContain(url);
    },
  );
});
