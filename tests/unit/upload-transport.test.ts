import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Sha256 } from '../../utils/sha256';
import { UploadChannel, uploadAckSchema } from '../../utils/upload-transport';
import { UploadSink } from '../../utils/automation/response-capture';

const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const limits = { maxBytes: 1_000_000, chunkBytes: 64 * 1024, window: 3 };

// A relay stand-in that acknowledges asynchronously and records the frames.
function relay(options: { failAt?: number; silent?: boolean } = {}) {
  const frames: Record<string, any>[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const received: Buffer[] = [];
  let channel!: UploadChannel;
  const send = (frame: Record<string, any>) => {
    frames.push(frame);
    const reply = (ack: Record<string, unknown>) =>
      setTimeout(() => channel.frame(uploadAckSchema.parse({ type: 'upload-ack', ...ack })), 1);
    if (options.silent && frame.type !== 'upload-start') return true;
    if (frame.type === 'upload-start')
      reply({ ref: frame.ref, state: 'started', uploadId: 'u'.repeat(32), ...limits });
    if (frame.type === 'upload-chunk') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      received.push(Buffer.from(frame.data, 'base64'));
      setTimeout(() => {
        inFlight--;
        channel.frame(
          uploadAckSchema.parse(
            frame.seq === options.failAt
              ? {
                  type: 'upload-ack',
                  uploadId: frame.uploadId,
                  state: 'failed',
                  code: 'UPLOAD_STORAGE_FULL',
                }
              : { type: 'upload-ack', uploadId: frame.uploadId, seq: frame.seq, state: 'chunk' },
          ),
        );
      }, 2);
    }
    if (frame.type === 'upload-end') {
      const all = Buffer.concat(received);
      reply({ uploadId: frame.uploadId, state: 'complete', bytes: all.length, sha256: hex(all) });
    }
    return true;
  };
  channel = new UploadChannel(send, limits);
  return { channel, frames, received, max: () => maxInFlight };
}

describe('Sha256', () => {
  it.each([0, 1, 55, 56, 63, 64, 65, 1000, 300_001])('matches node for %i bytes', (n) => {
    const data = randomBytes(n);
    const h = new Sha256();
    // Uneven update boundaries.
    for (let at = 0; at < n; at += 37 + (at % 101))
      h.update(data.subarray(at, at + 37 + (at % 101)));
    expect(h.hex()).toBe(hex(data));
  });
});

describe('UploadChannel', () => {
  it('streams in bounded chunks within the ack window and verifies the receipt', async () => {
    const r = relay();
    const data = randomBytes(700_001);
    const upload = await r.channel.begin({ name: 'big.bin', mimeType: 'application/octet-stream' });
    for (let at = 0; at < data.length; at += 200_000)
      await upload.write(data.subarray(at, at + 200_000));
    const receipt = await upload.finish();
    expect(receipt).toEqual({ uploadId: 'u'.repeat(32), bytes: data.length, sha256: hex(data) });
    expect(Buffer.concat(r.received)).toEqual(data);
    expect(r.max()).toBeLessThanOrEqual(limits.window);
    const chunks = r.frames.filter((f) => f.type === 'upload-chunk');
    expect(chunks.map((f) => f.seq)).toEqual(chunks.map((_, i) => i));
    expect(Math.max(...r.received.map((b) => b.length))).toBe(limits.chunkBytes);
  }, 20_000);

  it('refuses a declared or streamed file above the relay limit', async () => {
    const r = relay();
    await expect(
      r.channel.begin({ name: 'a', mimeType: 'text/plain', size: 2_000_000 }),
    ).rejects.toMatchObject({
      code: 'UPLOAD_TOO_LARGE',
    });
    const upload = await r.channel.begin({ name: 'a', mimeType: 'text/plain' });
    await expect(upload.write(new Uint8Array(1_000_001))).rejects.toMatchObject({
      code: 'UPLOAD_TOO_LARGE',
    });
    expect(r.frames.at(-1)).toMatchObject({ type: 'upload-abort' });
  });

  it('surfaces a relay failure to the writer', async () => {
    const r = relay({ failAt: 1 });
    const upload = await r.channel.begin({ name: 'a', mimeType: 'text/plain' });
    await expect(
      (async () => {
        for (let i = 0; i < 20; i++) await upload.write(new Uint8Array(limits.chunkBytes));
      })(),
    ).rejects.toMatchObject({ code: 'UPLOAD_STORAGE_FULL' });
  });

  it('fails pending uploads when the transport closes', async () => {
    const r = relay({ silent: true });
    const upload = await r.channel.begin({ name: 'a', mimeType: 'text/plain' });
    const writing = upload.write(new Uint8Array(limits.chunkBytes * 5));
    r.channel.close();
    await expect(writing).rejects.toMatchObject({ code: 'UPLOAD_TRANSPORT_CLOSED' });
    await expect(r.channel.begin({ name: 'a', mimeType: 'text/plain' })).rejects.toMatchObject({
      code: 'UPLOAD_TRANSPORT_CLOSED',
    });
  });

  it('times out a silent relay instead of waiting forever', async () => {
    vi.useFakeTimers();
    try {
      const frames: Record<string, any>[] = [];
      const channel: UploadChannel = new UploadChannel((f) => {
        frames.push(f);
        if (f.type === 'upload-start')
          queueMicrotask(() =>
            channel.frame({
              type: 'upload-ack',
              ref: f.ref as string,
              state: 'started',
              uploadId: 'x'.repeat(32),
            }),
          );
        return true;
      }, limits);
      const upload = await channel.begin({ name: 'a', mimeType: 'text/plain' });
      const writing = upload.write(new Uint8Array(limits.chunkBytes * 4));
      const check = expect(writing).rejects.toMatchObject({ code: 'UPLOAD_ABORTED' });
      await vi.advanceTimersByTimeAsync(31_000);
      await check;
      expect(frames.at(-1)).toMatchObject({ type: 'upload-abort', reason: 'ack-timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('UploadSink', () => {
  it('streams chunks and refuses content flagged across a chunk boundary', async () => {
    const r = relay();
    const sink = new UploadSink(
      () => r.channel.begin({ name: 'a.txt', mimeType: 'text/plain' }),
      (text) => text.includes('SECRET-VALUE'),
    );
    await sink.chunk(new TextEncoder().encode('hello SECRET-'));
    await expect(sink.chunk(new TextEncoder().encode('VALUE world'))).rejects.toMatchObject({
      code: 'DOWNLOAD_UNAVAILABLE',
    });
    sink.abort();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(r.frames.at(-1)).toMatchObject({ type: 'upload-abort' });
  });
  it('asks Remote to discard a completed upload that will not be delivered', async () => {
    const r = relay();
    const sink = new UploadSink(
      () => r.channel.begin({ name: 'a.txt', mimeType: 'text/plain' }),
      () => false,
    );
    await sink.chunk(new TextEncoder().encode('hello'));
    await sink.finish();
    sink.abort();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(r.frames.at(-1)).toMatchObject({
      type: 'upload-abort',
      uploadId: 'u'.repeat(32),
      reason: 'not-delivered',
    });
  });
});
