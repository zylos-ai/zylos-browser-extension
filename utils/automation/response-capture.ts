// Network capture of a page's own attachment response (button exports, form
// POSTs). The page sends its request exactly once; the extension never replays
// it. CDP Fetch pauses main-frame Document responses only, so fetch/XHR traffic
// is never touched. A matching attachment body is streamed in bounded chunks to
// a sink, then the request is failed so the browser saves nothing.
//
// Callers must keep interception short: enable right before the agent's click,
// disable on success, error and timeout.

import type { Upload } from '../upload-transport';

export type RawSend = (method: string, params?: Record<string, unknown>) => Promise<any>;
export type CaptureMeta = { name: string; mimeType: string; declaredBytes?: number };
export interface ChunkSink {
  // Resolve before the next chunk is read (backpressure). Throwing aborts capture.
  chunk(bytes: Uint8Array): void | Promise<void>;
}
export type CaptureResult = { name: string; mimeType: string; bytes: number };
type Header = { name: string; value: string };

// Content types a browser would not render in a tab and offers as a download.
const DOWNLOAD_TYPES = new Set([
  'application/octet-stream',
  'application/force-download',
  'application/x-download',
  'application/download',
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'text/csv',
]);
export const CHUNK_BYTES = 1024 * 1024;

function header(headers: Header[] | undefined, name: string) {
  const found = (headers ?? []).filter((h) => h.name.toLowerCase() === name);
  // Duplicate security-relevant headers make attribution ambiguous.
  return found.length === 1 ? found[0]!.value : found.length ? null : undefined;
}

// Returns the filename of an attachment disposition, '' when the disposition is
// an attachment without a usable name, or null when it is not an attachment.
export function dispositionName(value: string | null | undefined): string | null {
  if (!value) return null;
  const [kind, ...params] = value.split(';').map((part) => part.trim());
  if (kind?.toLowerCase() !== 'attachment') return null;
  let plain: string | undefined, extended: string | undefined;
  for (const param of params) {
    if (!param) continue;
    const match = /^(filename\*?)\s*=\s*(.*)$/i.exec(param);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const raw = match[2]!;
    if (key === 'filename') {
      if (plain !== undefined) return '';
      const quoted = /^"([^"\\]*)"$/.exec(raw);
      plain = quoted ? quoted[1]! : /^[\w.() -]+$/.test(raw) ? raw : '';
    } else {
      if (extended !== undefined) return '';
      const ext = /^UTF-8''([\w.%~()-]+)$/i.exec(raw);
      try {
        extended = ext ? decodeURIComponent(ext[1]!) : '';
      } catch {
        extended = '';
      }
    }
  }
  return extended || plain || '';
}

export function isAttachment(status: number | undefined, headers: Header[] | undefined) {
  if (status !== 200) return false;
  const disposition = header(headers, 'content-disposition');
  if (disposition === null) return true; // duplicates: treat as candidate, then reject on name
  if (dispositionName(disposition) !== null) return true;
  const type = header(headers, 'content-type')?.split(';')[0]!.trim().toLowerCase();
  return !!type && DOWNLOAD_TYPES.has(type);
}

function urlName(url: string) {
  try {
    const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return /\.[^.]+$/.test(base) ? base : '';
  } catch {
    return '';
  }
}

function decode(data: string, base64: boolean) {
  if (!base64) return new TextEncoder().encode(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Upper bound on waiting for the reader after its stream was closed.
export const STOP_READ_MS = 5_000;

export class ResponseCapture {
  private enabled = false;
  private armedAt = 0;
  private candidate?: string;
  private ambiguous = false;
  private failed?: unknown;
  private refused = false;
  private done?: CaptureResult;
  private stopping = false;
  private queue: Promise<unknown> = Promise.resolve();
  private reading?: Promise<void>;
  // The stream being read, so stop() can close it under a read that never returns.
  private streaming?: { id: string; stream?: string };
  private pending = new Set<string>();
  // Fetch request ids of redirect responses in a chain that started with a
  // same-origin main-frame navigation after the click.
  private chain = new Set<string>();

  constructor(
    private options: {
      frameId: string;
      origin: string;
      raw: RawSend;
      // Site check for the URL of every captured response, same-origin ones
      // included: an interactive origin may still deny a path (/billing ...).
      allowUrl: (url: string) => boolean;
      sink: (meta: CaptureMeta) => ChunkSink;
      // True when the page kept a new-tab submission or link of this click in
      // this tab. Its navigation must then deliver a file: any other final
      // response (a page, an error) is aborted so the page is not replaced.
      keptInTab?: () => boolean;
      windowMs: number;
      chunkBytes?: number;
    },
  ) {}

  async start() {
    await this.options.raw('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }],
    });
    this.enabled = true;
  }

  // Called immediately before the agent's own click/submit.
  arm() {
    this.armedAt = Date.now();
  }

  get started() {
    return !!this.candidate;
  }

  // A navigation kept in this tab answered with something other than a file
  // and was aborted; the page was left as it was.
  get notFile() {
    return this.refused;
  }

  // Throws on ambiguity or a failed stream; returns the file once fully read.
  get result(): CaptureResult | undefined {
    if (this.ambiguous) throw Object.assign(new Error('ambiguous'), { code: 'DOWNLOAD_AMBIGUOUS' });
    if (this.failed) throw this.failed;
    return this.done;
  }

  event(method: string, params: any) {
    if (method !== 'Fetch.requestPaused' || !this.enabled) return;
    const id = params?.requestId;
    if (typeof id !== 'string') return;
    this.pending.add(id);
    this.queue = this.queue.then(() => this.paused(params)).catch(() => {});
  }

  private async resume(params: any) {
    const id = params.requestId;
    try {
      // Error responses and request-stage pauses resume as requests.
      if (params.responseStatusCode === undefined || params.responseErrorReason)
        await this.options.raw('Fetch.continueRequest', { requestId: id });
      else await this.options.raw('Fetch.continueResponse', { requestId: id });
    } finally {
      this.pending.delete(id);
    }
  }

  private async abort(id: string) {
    try {
      await this.options.raw('Fetch.failRequest', { requestId: id, errorReason: 'Aborted' });
    } finally {
      this.pending.delete(id);
    }
  }

  private inWindow(params: any) {
    return (
      this.armedAt > 0 &&
      Date.now() - this.armedAt <= this.options.windowMs &&
      params.frameId === this.options.frameId &&
      params.resourceType === 'Document'
    );
  }

  // Every hop a capture may pass through or end at gets the same checks:
  // http(s), no credentials in the URL, and the site rules (allowUrl).
  private eligible(url: unknown): URL | undefined {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url as string);
    } catch {
      return undefined;
    }
    if (
      !['https:', 'http:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      !this.options.allowUrl(parsed.href)
    )
      return undefined;
    return parsed;
  }

  // A response belongs to this click when it is a same-origin main-frame
  // response with no redirect before it, or when it ends a redirect chain in
  // which every hop, from a same-origin start, passed eligible(). A refused
  // hop anywhere breaks the chain, so a denied path cannot redirect its way
  // to an allowed one.
  private ours(params: any) {
    const parsed = this.eligible(params?.request?.url);
    if (!parsed || !this.inWindow(params)) return false;
    const from = params.redirectedRequestId;
    if (from !== undefined) return typeof from === 'string' && this.chain.has(from);
    return parsed.origin === this.options.origin;
  }

  private matches(params: any) {
    return this.ours(params) && isAttachment(params.responseStatusCode, params.responseHeaders);
  }

  private async paused(params: any) {
    const id: string = params.requestId;
    const status = params.responseStatusCode;
    if (
      typeof status === 'number' &&
      status >= 300 &&
      status < 400 &&
      !params.responseErrorReason &&
      this.inWindow(params) &&
      // Every hop passes the same checks as a final response.
      (() => {
        const hop = this.eligible(params.request?.url);
        if (!hop) return false;
        // A chain root has no predecessor; later hops must continue a known chain.
        return params.redirectedRequestId === undefined
          ? hop.origin === this.options.origin
          : this.chain.has(params.redirectedRequestId);
      })()
    )
      this.chain.add(id);
    if (!isAttachment(params.responseStatusCode, params.responseHeaders)) {
      const redirect =
        typeof status === 'number' && status >= 300 && status < 400 && !params.responseErrorReason;
      if (!redirect && !this.candidate && this.inWindow(params) && this.options.keptInTab) {
        // CDP cannot query the page while this navigation is pending, so the
        // page reports a kept navigation through an event before it starts.
        if (this.options.keptInTab()) {
          this.refused = true;
          return this.abort(id);
        }
      }
      return this.resume(params);
    }
    // Stopping: start no new capture (no upload start/abort round trip). An
    // attachment of this click is blocked, never left to the browser, and
    // makes a capture already in progress ambiguous.
    if (this.stopping && this.matches(params)) {
      if (this.candidate) this.ambiguous = true;
      return this.abort(id);
    }
    // An attachment outside the rules is not ours. Leave it to the browser,
    // unless a capture is in progress: then a second file is ambiguous.
    if (!this.matches(params) && !this.candidate) return this.resume(params);
    if (this.candidate) {
      this.ambiguous = true;
      return this.abort(id);
    }
    this.candidate = id;
    const headers = params.responseHeaders as Header[];
    const disposition = header(headers, 'content-disposition');
    const name =
      disposition === null ? '' : (dispositionName(disposition) ?? urlName(params.request.url));
    const mimeType =
      header(headers, 'content-type')?.split(';')[0]!.trim().toLowerCase() ||
      'application/octet-stream';
    // Content-Length counts the encoded body; the stream is decoded. With a
    // content coding the decoded size is unknown until the end.
    const coding = header(headers, 'content-encoding')?.trim().toLowerCase();
    const length =
      coding && coding !== 'identity' ? NaN : Number(header(headers, 'content-length'));
    this.reading = this.read(id, {
      name: name || '',
      mimeType,
      ...(Number.isSafeInteger(length) && length > 0 ? { declaredBytes: length } : {}),
    });
    // Do not block other paused requests behind a long stream.
  }

  private async read(id: string, meta: CaptureMeta) {
    let stream: string | undefined;
    let bytes = 0;
    const current: { id: string; stream?: string } = { id };
    this.streaming = current;
    try {
      const sink = this.options.sink(meta);
      ({ stream } = await this.options.raw('Fetch.takeResponseBodyAsStream', { requestId: id }));
      if (typeof stream !== 'string') throw new Error('no stream');
      current.stream = stream;
      while (true) {
        if (this.ambiguous || this.stopping) throw new Error('aborted');
        const chunk = await this.options.raw('IO.read', {
          handle: stream,
          size: this.options.chunkBytes ?? CHUNK_BYTES,
        });
        if (chunk.data) {
          const part = decode(chunk.data, !!chunk.base64Encoded);
          bytes += part.byteLength;
          await sink.chunk(part);
        }
        if (chunk.eof) break;
      }
      if (meta.declaredBytes !== undefined && meta.declaredBytes !== bytes)
        throw new Error('length mismatch');
      this.done = { name: meta.name, mimeType: meta.mimeType, bytes };
    } catch (error) {
      this.failed ??= error;
    } finally {
      if (this.streaming === current) this.streaming = undefined;
      if (stream) await this.options.raw('IO.close', { handle: stream }).catch(() => {});
      // Never let the browser save it; the page stays where it was.
      await this.abort(id).catch(() => {});
    }
  }

  // Always call. Resolves every paused request before disabling interception:
  // Fetch.disable would otherwise release a held attachment to the browser.
  get waiting() {
    return this.pending.size > 0;
  }

  async stop() {
    this.stopping = true;
    // A stalled server leaves IO.read pending, and the reader closes its stream
    // only after that read returns. Close the stream and fail the request first,
    // but do not rely on that to end the read (Chrome 146 does not); wait for
    // the reader at most STOP_READ_MS, then go on.
    const streaming = this.streaming;
    if (streaming) {
      if (streaming.stream)
        await this.options.raw('IO.close', { handle: streaming.stream }).catch(() => {});
      await this.abort(streaming.id).catch(() => {});
    }
    if (this.reading) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.reading.catch(() => {}),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_READ_MS))),
      ]).finally(() => clearTimeout(timer));
    }
    await this.queue.catch(() => {});
    for (const id of [...this.pending]) await this.abort(id).catch(() => {});
    if (this.enabled) await this.options.raw('Fetch.disable').catch(() => {});
    this.enabled = false;
  }
}

// Sink for relays without chunked uploads: the single-message Agent delivery path
// carries at most `limit` bytes. Larger files are counted (not kept) and
// reported by size.
export class BoundedSink implements ChunkSink {
  private parts: Uint8Array[] = [];
  bytes = 0;
  constructor(private limit: number) {}
  chunk(bytes: Uint8Array) {
    this.bytes += bytes.byteLength;
    if (this.bytes > this.limit) this.parts = [];
    else this.parts.push(bytes);
  }
  get overflow() {
    return this.bytes > this.limit;
  }
  base64() {
    if (this.overflow) return undefined;
    let binary = '';
    for (const part of this.parts)
      for (let i = 0; i < part.length; i += 8192)
        binary += String.fromCharCode(...part.subarray(i, i + 8192));
    return btoa(binary);
  }
}

// Production sink when Remote supports chunked uploads: every chunk is checked
// and streamed to Remote before the next one is read, so the extension holds
// at most the upload window of the file. `reject` sees each chunk as Latin-1
// text with a short overlap of the previous one, and aborts the capture when
// it returns true (for example a credential in the content).
const SCAN_OVERLAP = 512;
export class UploadSink implements ChunkSink {
  private upload: Promise<Upload>;
  private tail = '';
  private finished = false;
  bytes = 0;
  /** When the last chunk reached Remote; a stalled stream is ended by the caller. */
  progressAt = Date.now();
  constructor(
    begin: () => Promise<Upload>,
    private reject: (text: string) => boolean,
  ) {
    this.upload = begin();
    this.upload.catch(() => {});
  }
  async chunk(bytes: Uint8Array) {
    let text = this.tail;
    for (let i = 0; i < bytes.length; i += 8192)
      text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    if (this.reject(text))
      throw Object.assign(new Error('content refused'), { code: 'DOWNLOAD_UNAVAILABLE' });
    this.tail = text.slice(-SCAN_OVERLAP);
    this.bytes += bytes.byteLength;
    await (await this.upload).write(bytes);
    this.progressAt = Date.now();
  }
  async finish() {
    this.finished = true;
    return (await this.upload).finish();
  }
  // Call when the file will not be delivered. Before finish() this stops the
  // upload; after it, Remote discards the completed file.
  abort() {
    const finished = this.finished;
    this.upload.then(
      (u) => (finished ? u.discard() : u.abort()),
      () => {},
    );
    this.finished = true;
  }
}

// Signs that a click is still producing a file: page requests started after the
// click that have not finished. Network events come from the tab's own session.
// Long-lived channels never finish and are not counted.
const IGNORED_TYPES = new Set(['WebSocket', 'EventSource', 'Ping', 'Media', 'Manifest']);
export class ClickActivity {
  private armed = false;
  private inflight = new Set<string>();
  private last = 0;
  private any = false;
  constructor(private now = () => Date.now()) {}
  arm() {
    this.armed = true;
    this.last = this.now();
  }
  event(method: string, params: any) {
    if (!this.armed) return;
    const id = params?.requestId;
    if (typeof id !== 'string') return;
    if (method === 'Network.requestWillBeSent') {
      if (IGNORED_TYPES.has(params.type)) return;
      this.inflight.add(id);
      this.any = true;
      this.last = this.now();
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      if (this.inflight.delete(id)) this.last = this.now();
    }
  }
  get pending() {
    return this.inflight.size > 0;
  }
  // Milliseconds since the click (no request yet) or since the last request
  // ended, while nothing is in flight.
  idleMs() {
    return this.pending ? 0 : this.now() - this.last;
  }
  get seen() {
    return this.any;
  }
}
