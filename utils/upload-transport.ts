// Chunked file delivery to Remote (capability "upload-chunks-v1").
//
// One decision envelope must fit in Remote's 8 MiB WebSocket message, so a
// large task download is streamed to Remote first and the envelope carries
// only a reference: {type:'file', id, name, mimeType, bytes, uploadId, sha256}.
// Remote writes the chunks to a temp file, verifies size and SHA-256 and hands
// the file to the Agent when it receives the envelope.
//
//   upload-start {ref, name, mimeType, size?} -> upload-ack started {uploadId, chunkBytes, window}
//   upload-chunk {uploadId, seq, data}        -> upload-ack chunk {seq}
//   upload-end   {uploadId, bytes, sha256}    -> upload-ack complete
//   upload-abort {uploadId, reason}           (no reply; also discards a completed,
//                                             not yet delivered upload)
//
// At most `window` chunks are unacknowledged, so the extension never holds
// more than window x chunkBytes of the file. Relays without the capability
// keep the single-message attachment path and its ~5 MiB limit
// (EXPORT_BYTES = 5,250,000 bytes).
import { z } from 'zod';
import { Sha256 } from './sha256';

export const UPLOAD_CAPABILITY = 'upload-chunks-v1';
const ACK_TIMEOUT_MS = 30_000;

export const uploadLimitsSchema = z.object({
  maxBytes: z.number().int().positive(),
  chunkBytes: z
    .number()
    .int()
    .min(16 * 1024)
    .max(4 * 1024 * 1024),
  window: z.number().int().min(1).max(64),
});
export type UploadLimits = z.infer<typeof uploadLimitsSchema>;

export const uploadAckSchema = z.object({
  type: z.literal('upload-ack'),
  state: z.enum(['started', 'chunk', 'complete', 'failed']),
  ref: z.string().max(128).optional(),
  uploadId: z.string().max(64).optional(),
  seq: z.number().int().nonnegative().optional(),
  bytes: z.number().int().optional(),
  sha256: z.string().max(64).optional(),
  code: z.string().max(64).optional(),
  chunkBytes: z.number().int().optional(),
  window: z.number().int().optional(),
  maxBytes: z.number().int().optional(),
});
export type UploadAck = z.infer<typeof uploadAckSchema>;

export type UploadMeta = { name: string; mimeType: string; size?: number };
export type UploadReceipt = { uploadId: string; bytes: number; sha256: string };

function uploadError(code: string) {
  return Object.assign(new Error(`Upload to Remote failed (${code})`), { code });
}

function base64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

type Waiter = { resolve: (ack: UploadAck) => void; reject: (error: unknown) => void };

export class UploadChannel {
  private uploads = new Map<string, Upload>();
  private starting = new Map<string, Waiter>();
  private closed = false;
  constructor(
    private send: (frame: Record<string, unknown>) => boolean,
    readonly limits: UploadLimits,
  ) {}

  get maxBytes() {
    return this.limits.maxBytes;
  }

  frame(ack: UploadAck) {
    if (ack.state === 'started' || (ack.state === 'failed' && ack.ref && !ack.uploadId)) {
      const waiter = ack.ref ? this.starting.get(ack.ref) : undefined;
      if (!waiter) return;
      this.starting.delete(ack.ref!);
      if (ack.state === 'started') waiter.resolve(ack);
      else waiter.reject(uploadError(ack.code ?? 'UPLOAD_FAILED'));
      return;
    }
    if (ack.uploadId) this.uploads.get(ack.uploadId)?.ack(ack);
  }

  async begin(meta: UploadMeta): Promise<Upload> {
    if (this.closed) throw uploadError('UPLOAD_TRANSPORT_CLOSED');
    if (meta.size !== undefined && meta.size > this.limits.maxBytes)
      throw uploadError('UPLOAD_TOO_LARGE');
    const ref = crypto.randomUUID();
    const ack = await new Promise<UploadAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.starting.delete(ref);
        reject(uploadError('UPLOAD_TIMEOUT'));
      }, ACK_TIMEOUT_MS);
      this.starting.set(ref, {
        resolve: (a) => (clearTimeout(timer), resolve(a)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      if (!this.send({ type: 'upload-start', ref, ...meta })) {
        this.starting.delete(ref);
        clearTimeout(timer);
        reject(uploadError('UPLOAD_TRANSPORT_CLOSED'));
      }
    });
    if (!ack.uploadId) throw uploadError('UPLOAD_FAILED');
    const upload = new Upload(
      ack.uploadId,
      Math.min(ack.chunkBytes ?? this.limits.chunkBytes, this.limits.chunkBytes),
      Math.min(ack.window ?? this.limits.window, this.limits.window),
      Math.min(ack.maxBytes ?? this.limits.maxBytes, this.limits.maxBytes),
      this.send,
      () => this.uploads.delete(ack.uploadId!),
    );
    this.uploads.set(ack.uploadId, upload);
    return upload;
  }

  // Transport lost: Remote has already discarded unfinished uploads.
  close() {
    this.closed = true;
    for (const waiter of this.starting.values())
      waiter.reject(uploadError('UPLOAD_TRANSPORT_CLOSED'));
    this.starting.clear();
    for (const upload of [...this.uploads.values()])
      upload.fail(uploadError('UPLOAD_TRANSPORT_CLOSED'));
  }
}

export class Upload {
  private hash = new Sha256();
  private seq = 0;
  private acked = 0;
  bytes = 0;
  private error?: unknown;
  private wake?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private ended?: { resolve: (r: UploadReceipt) => void; reject: (e: unknown) => void };
  private done = false;

  constructor(
    readonly uploadId: string,
    private chunkBytes: number,
    private window: number,
    private maxBytes: number,
    private send: (frame: Record<string, unknown>) => boolean,
    private forget: () => void,
  ) {}

  // Resolves once the bytes are sent and the window has room again.
  async write(bytes: Uint8Array) {
    for (let at = 0; at < bytes.length; at += this.chunkBytes) {
      const part = bytes.subarray(at, at + this.chunkBytes);
      while (!this.error && this.seq - this.acked >= this.window)
        await new Promise<void>((resolve) => (this.wake = resolve));
      if (this.error) throw this.error;
      if (this.bytes + part.length > this.maxBytes) {
        this.abort('too-large');
        throw uploadError('UPLOAD_TOO_LARGE');
      }
      this.hash.update(part);
      this.bytes += part.length;
      if (
        !this.send({
          type: 'upload-chunk',
          uploadId: this.uploadId,
          seq: this.seq++,
          data: base64(part),
        })
      )
        this.fail(uploadError('UPLOAD_TRANSPORT_CLOSED'));
      this.arm();
    }
    if (this.error) throw this.error;
  }

  async finish(): Promise<UploadReceipt> {
    if (this.error) throw this.error;
    const sha256 = this.hash.hex();
    const bytes = this.bytes;
    const receipt = new Promise<UploadReceipt>(
      (resolve, reject) => (this.ended = { resolve, reject }),
    );
    if (!this.send({ type: 'upload-end', uploadId: this.uploadId, bytes, sha256 }))
      this.fail(uploadError('UPLOAD_TRANSPORT_CLOSED'));
    this.arm();
    const result = await receipt;
    if (result.bytes !== bytes || result.sha256 !== sha256)
      throw uploadError('UPLOAD_HASH_MISMATCH');
    return result;
  }

  // A completed upload that will not be delivered: Remote deletes it now
  // instead of after its unclaimed-upload TTL.
  discard() {
    this.send({ type: 'upload-abort', uploadId: this.uploadId, reason: 'not-delivered' });
  }

  abort(reason = 'aborted') {
    if (this.done) return;
    this.send({ type: 'upload-abort', uploadId: this.uploadId, reason });
    this.fail(uploadError('UPLOAD_ABORTED'));
  }

  ack(ack: UploadAck) {
    if (this.done) return;
    if (ack.state === 'failed') return this.fail(uploadError(ack.code ?? 'UPLOAD_FAILED'));
    if (ack.state === 'chunk') {
      if (ack.seq !== this.acked) return this.fail(uploadError('UPLOAD_OUT_OF_ORDER'));
      this.acked++;
      this.arm();
      this.wake?.();
      return;
    }
    if (ack.state === 'complete' && this.ended) {
      this.settle();
      this.ended.resolve({
        uploadId: this.uploadId,
        bytes: ack.bytes ?? -1,
        sha256: ack.sha256 ?? '',
      });
    }
  }

  fail(error: unknown) {
    if (this.done) return;
    this.error = error;
    this.settle();
    this.wake?.();
    this.ended?.reject(error);
  }

  private settle() {
    this.done = true;
    clearTimeout(this.timer);
    this.forget();
  }

  // Remote must acknowledge progress; a silent relay cannot stall a task forever.
  private arm() {
    clearTimeout(this.timer);
    if (this.seq > this.acked || this.ended)
      this.timer = setTimeout(() => this.abort('ack-timeout'), ACK_TIMEOUT_MS);
  }
}

// The connected relay's channel, set while a capable relay is ready.
let channel: UploadChannel | undefined;
export function setUploadChannel(next: UploadChannel | undefined) {
  channel?.close();
  channel = next;
}
export function uploadChannel() {
  return channel;
}
