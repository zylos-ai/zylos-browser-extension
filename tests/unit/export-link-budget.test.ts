// Link mode with a chunk-capable relay: the page's own fetch streams while
// bytes arrive, but never past the command's remaining time (budgetMs).
import { afterEach, describe, expect, it, vi } from 'vitest';
import source from '../../utils/automation/injected/export-file.js?raw';

const prepareExport = new Function(`return (${source})`)() as (
  this: Element,
  mode: string,
  limit: number,
  origin: string,
  href: string,
  retarget: null,
  budgetMs?: number | null,
) => Promise<unknown>;
const LARGE = 500 << 20;

// A body that yields one byte every `everyMs` until aborted.
function trickle(everyMs: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          controller.enqueue(new Uint8Array([1]));
          resolve();
        }, everyMs);
      });
    },
  });
}
function link() {
  const a = document.createElement('a');
  a.href = location.origin + '/big.bin';
  a.setAttribute('download', 'big.bin');
  document.body.append(a);
  return a;
}
function mockFetch(everyMs: number) {
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
      signals.push(init.signal);
      return {
        type: 'basic',
        status: 200,
        redirected: false,
        headers: new Headers({ 'content-type': 'application/octet-stream' }),
        body: trickle(everyMs, init.signal),
      };
    }),
  );
  return signals;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('link-mode page fetch budget', () => {
  it('aborts a transfer that keeps trickling once the command budget is spent', async () => {
    vi.useFakeTimers();
    const signals = mockFetch(50_000); // a byte every 50 s: never idle for 60 s
    const a = link();
    const done = prepareExport.call(a, 'link', LARGE, location.origin, a.href, null, 300_000);
    const outcome = done.then(
      () => 'resolved',
      () => 'rejected',
    );
    await vi.advanceTimersByTimeAsync(299_000);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals[0]!.aborted).toBe(true);
    expect(await outcome).toBe('rejected');
    // No timer of the transfer is left behind.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its transfer timers when the file arrives', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        type: 'basic',
        status: 200,
        redirected: false,
        headers: new Headers({ 'content-type': 'application/octet-stream' }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          },
        }),
      })),
    );
    const a = link();
    const handle = await prepareExport.call(
      a,
      'link',
      LARGE,
      location.origin,
      a.href,
      null,
      900_000,
    );
    expect(typeof handle).toBe('function');
    // Only the page's hold on the fetched file remains.
    expect(vi.getTimerCount()).toBe(1);
  });

  it('aborts after 60 s without bytes', async () => {
    vi.useFakeTimers();
    const signals = mockFetch(70_000);
    const a = link();
    const done = prepareExport.call(a, 'link', LARGE, location.origin, a.href, null, 900_000);
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(59_000);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals[0]!.aborted).toBe(true);
  });
});
