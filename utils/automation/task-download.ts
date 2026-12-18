import prepareExport from './injected/export-file.js?raw';
import { IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, attachmentSchema } from '../attachments';
import { mimeTypeForName } from '../file-attachments';
import { looksLikeBinarySecret, looksLikeSecret, pageOrigin } from './network-observation';
import { siteAccessMode } from '../site-access';
import { otpSecrets, passwordSecrets } from '../otp-secrets';
import type { Send } from './frames';
import {
  BoundedSink,
  ClickActivity,
  ResponseCapture,
  UploadSink,
  type CaptureResult,
  type RawSend,
} from './response-capture';
import { uploadChannel } from '../upload-transport';

// A button may submit a form or start a server-side export whose attachment
// arrives long after the click. The blob path keeps its short window.
export const NETWORK_WAIT_MS = 150_000;
// A large file streams for as long as bytes keep arriving (bounded by the
// download-file operation budget); it ends when none arrive for STALL_MS.
export const STALL_MS = 60_000;
const BLOB_WAIT_MS = 20_000;
// Early end when the click shows no sign of a download: no request at all
// within EARLY_MS, or none in flight for QUIET_MS after the last one ended.
// A pending request (a slow server export) keeps the full NETWORK_WAIT_MS.
export const EARLY_MS = 5_000;
export const QUIET_MS = BLOB_WAIT_MS;
// Time after a new tab opened by the click before the command ends; the
// clicked tab may still deliver the file in place.
export const NEW_TAB_GRACE_MS = 1_000;

// The whole file travels as Base64 inside one decision envelope. Remote's
// WebSocket accepts 8 MiB per message and both sides cap one request's
// attachments at MAX_ATTACHMENT_BYTES (7,000,000 Base64 characters).
export const EXPORT_BYTES = MAX_ATTACHMENT_BYTES;
const SAFE_NAME = /^(?!\.+$)[^/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]{1,120}$/;
function fail(code = 'DOWNLOAD_UNAVAILABLE'): never {
  throw Object.assign(
    new Error('Export not shared. A download may have occurred. Do not repeat automatically.'),
    { code },
  );
}
// Name and size only. The file is not shared, so the Agent can ask the owner
// for a smaller export. A button export may have saved a local copy.
// `bytes` undefined: the size is unknown (no Content-Length), only that it
// passed the limit while streaming.
function tooLarge(
  name: unknown,
  bytes: number | undefined,
  saved: boolean,
  limit = EXPORT_BYTES,
): never {
  const label =
    typeof name === 'string' && SAFE_NAME.test(name) && !looksLikeSecret(name)
      ? JSON.stringify(name)
      : 'The file';
  throw Object.assign(
    new Error(
      (bytes === undefined
        ? `${label} is larger than the ${limit}-byte delivery limit and was not shared.`
        : `${label} is ${bytes} bytes, above the ${limit}-byte delivery limit, and was not shared.`) +
        (saved ? ' The browser may keep the local download.' : ' Nothing was saved.') +
        ' Tell the owner and ask for a smaller export. Do not retry automatically.',
    ),
    { code: 'DOWNLOAD_TOO_LARGE' },
  );
}
function failNotFile(): never {
  throw Object.assign(
    new Error(
      'The control opens its result in a new tab. It was kept in this tab to capture a file, ' +
        'but the response was a page, not a file, so it was stopped and the page was left as it ' +
        'was. Nothing was shared or saved. Do not repeat automatically; tell the owner.',
    ),
    { code: 'DOWNLOAD_NOT_FILE' },
  );
}
function failNewTab(closed: boolean): never {
  throw Object.assign(
    new Error(
      'The control opened its result in a new browser tab. Files delivered to a new tab ' +
        'cannot be captured, so nothing was shared. ' +
        (closed
          ? 'The new tab was still loading and was closed, so the browser should not save a copy.'
          : 'The browser may keep a local download.') +
        ' Do not repeat automatically. Tell the owner, or look for a direct download link.',
    ),
    { code: 'DOWNLOAD_NEW_TAB' },
  );
}
type PageStatus = { state: 'ready' | 'tooLarge' | 'invalid'; name: string; bytes: number };
type Receipt = { name: string; url: string; guid: string; bytes: number };
export function downloadFile(receipt: Receipt, data: unknown) {
  const { name, bytes } = receipt;
  // Any file type or no extension. Keep the name free of paths and controls.
  const guessed = typeof name === 'string' ? mimeTypeForName(name) : '';
  // File attachments cannot carry image MIME types; send images as binary.
  const mimeType = (IMAGE_MIME_TYPES as readonly string[]).includes(guessed)
    ? 'application/octet-stream'
    : guessed;
  if (!SAFE_NAME.test(name) || looksLikeSecret(name) || !Number.isSafeInteger(bytes) || bytes < 1)
    fail();
  if (bytes > EXPORT_BYTES) tooLarge(name, bytes, true);
  if (typeof data !== 'string' || data.length !== Math.ceil(bytes / 3) * 4) fail();
  const parsed = attachmentSchema.safeParse({
    type: 'file',
    id: crypto.randomUUID(),
    name,
    bytes,
    mimeType,
    data,
  });
  if (!parsed.success) fail();
  const binary = atob(data);
  if (btoa(binary) !== data || looksLikeSecret(binary)) fail();
  for (const secret of [...otpSecrets(), ...passwordSecrets()]) {
    if (
      secret.length >= 6 &&
      (name.includes(secret) ||
        binary.includes(String.fromCharCode(...new TextEncoder().encode(secret))))
    )
      fail();
  }
  return parsed.data;
}

// Rejects (as a failed download) when `work` makes no progress for STALL_MS.
function withStall<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          fail();
        } catch (error) {
          reject(error);
        }
      }, STALL_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Name and MIME for a file streamed to Remote. Checked before any byte is
// sent; Remote verifies the content against the size and hash.
function uploadMeta(name: string) {
  const guessed = mimeTypeForName(name);
  const mimeType = (IMAGE_MIME_TYPES as readonly string[]).includes(guessed)
    ? 'application/octet-stream'
    : guessed;
  if (!SAFE_NAME.test(name) || looksLikeSecret(name)) fail();
  for (const secret of [...otpSecrets(), ...passwordSecrets()])
    if (secret.length >= 6 && name.includes(secret)) fail();
  return { name, mimeType };
}
// A NUL byte never occurs in text exports (CSV, JSON, HTML) and is common in
// binary files (zip, video, images). Binary content keeps every check, but
// key=value and Bearer need a token-length value (looksLikeBinarySecret);
// the user's own secrets are checked either way.
export function refusedContent(text: string) {
  if (text.includes('\u0000') ? looksLikeBinarySecret(text) : looksLikeSecret(text)) return true;
  for (const secret of [...otpSecrets(), ...passwordSecrets()])
    if (
      secret.length >= 6 &&
      text.includes(String.fromCharCode(...new TextEncoder().encode(secret)))
    )
      return true;
  return false;
}

// CDP supplies trusted tab, frame, GUID, completion and byte count. The page
// supplies untrusted bytes. Never use URL data as a fetch target here.
export class DownloadReceipt {
  private started?: Receipt;
  private done = false;
  private invalid = false;
  private oversize = false;
  constructor(
    private frameId: string,
    private origin: string,
    private limit = EXPORT_BYTES,
  ) {}
  event(method: string, params: any) {
    if (method === 'Page.downloadWillBegin') {
      if (
        this.started ||
        params?.frameId !== this.frameId ||
        !params.guid ||
        typeof params.suggestedFilename !== 'string' ||
        typeof params.url !== 'string' ||
        !params.url.startsWith('blob:' + this.origin + '/')
      ) {
        this.invalid = true;
        return;
      }
      this.started = {
        name: params.suggestedFilename,
        url: params.url,
        guid: params.guid,
        bytes: 0,
      };
    }
    if (method !== 'Page.downloadProgress' || !this.started || params?.guid !== this.started.guid)
      return;
    if (params.state === 'canceled') this.invalid = true;
    // Wait for completion to report the final size of an oversized file.
    if (params.receivedBytes > this.limit) this.oversize = true;
    if (params.state === 'completed') {
      if (
        this.done ||
        !Number.isSafeInteger(params.receivedBytes) ||
        params.receivedBytes < 1 ||
        (params.totalBytes > 0 && params.totalBytes !== params.receivedBytes)
      )
        this.invalid = true;
      this.done = true;
      this.started.bytes = params.receivedBytes;
    }
  }
  get pending() {
    return !!this.started;
  }
  get result() {
    if (this.invalid) fail();
    if (this.done && this.started && (this.oversize || this.started.bytes > this.limit))
      tooLarge(this.started.name, this.started.bytes, true, this.limit);
    return this.done ? this.started : undefined;
  }
}

export async function exportSpreadsheet(
  mode: 'link' | 'button',
  tabId: number,
  frameId: string,
  page: string,
  objectId: string,
  send: Send,
  click: () => Promise<unknown>,
  check: () => void,
  raw?: RawSend,
  // The command's deadline; bounds the page's own transfer in link mode.
  deadline?: number,
) {
  const origin = pageOrigin(page);
  if (!origin) fail();
  check();
  // Site rules can block individual paths even on an interactive origin.
  // Read the actual resolved URL in the isolated world and require it to
  // remain unchanged through fetch and save. Never take a URL from the Agent.
  let href = '';
  if (mode === 'link') {
    const resolved = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration:
        'function(){return this instanceof HTMLAnchorElement ? this.href : null}',
      returnByValue: true,
    });
    href = resolved.result?.value;
    if (
      resolved.exceptionDetails ||
      typeof href !== 'string' ||
      href.length > 8192 ||
      pageOrigin(href) !== origin ||
      siteAccessMode(href) !== 'interactive'
    )
      fail();
    check();
  }
  // A relay with chunked uploads takes files up to its own limit, streamed as
  // they are read; otherwise the file must fit one decision envelope.
  const channel = uploadChannel();
  const limit = channel ? channel.maxBytes : EXPORT_BYTES;
  // Button mode keeps a new-tab export in this tab while its navigations are
  // intercepted. The page reports that through a binding with a random name
  // and token (only the page script gets the token; a forged report can only
  // make the extension stop a navigation, never capture more).
  let kept: { name: string; token: string } | undefined;
  let keptInTab = false;
  if (mode === 'button' && raw) {
    const random = () =>
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
    const candidate = { name: '__coco_' + random(), token: random() };
    try {
      await raw('Runtime.addBinding', { name: candidate.name });
      kept = candidate;
    } catch {}
  }
  try {
    check();
    const monitor = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: prepareExport,
      objectGroup: 'coco-browser',
      arguments: [
        { value: mode },
        { value: limit },
        { value: origin },
        { value: href },
        // Keep new-tab exports in this tab only while its navigations are intercepted.
        { value: kept ?? null },
        { value: deadline === undefined ? null : Math.max(1, deadline - Date.now()) },
      ],
      awaitPromise: true,
    });
    const handle = monitor.result?.objectId;
    if (!monitor.exceptionDetails && typeof monitor.result?.value === 'string') {
      let report: { tooLarge?: unknown; name?: unknown; redirected?: unknown } = {};
      try {
        report = JSON.parse(monitor.result.value);
      } catch {}
      if (report.redirected === true)
        throw Object.assign(
          new Error(
            'The link redirects, and link mode downloads only a direct same-origin file. ' +
              'Nothing was fetched from the redirect target or saved. Use button mode on the same control.',
          ),
          { code: 'DOWNLOAD_REDIRECTED' },
        );
      if (Number.isSafeInteger(report.tooLarge) && (report.tooLarge as number) > limit)
        tooLarge(report.name, report.tooLarge as number, false, limit);
    }
    if (monitor.exceptionDetails || !handle) fail();
    const invoke = async (op: string, offset?: number) => {
      const response = await send('Runtime.callFunctionOn', {
        objectId: handle,
        functionDeclaration: 'function(op,offset){return this(op,offset)}',
        arguments: [{ value: op }, { value: offset ?? null }],
        returnByValue: true,
        awaitPromise: true,
        ...(op === 'save' ? { userGesture: true } : {}),
      });
      if (response.exceptionDetails) fail();
      return response.result?.value;
    };
    const receipt = new DownloadReceipt(frameId, origin, limit);
    // Streams the observed file from the page to Remote in bounded chunks. Each
    // chunk is checked for credentials and sent before the next one is read.
    const streamFromPage = async (name: string, bytes: number, saved: boolean) => {
      if (!channel || !Number.isSafeInteger(bytes) || bytes < 1) fail();
      const named = uploadMeta(name);
      const sink = track(
        new UploadSink(() => channel.begin({ ...named, size: bytes }), refusedContent),
      );
      try {
        while (sink.bytes < bytes) {
          const chunk = await withStall(invoke('chunk', sink.bytes));
          check();
          if (typeof chunk !== 'string' || !chunk) fail();
          const binary = atob(chunk);
          const part = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
          await sink.chunk(part);
        }
      } catch (error) {
        if ((error as { code?: string }).code === 'UPLOAD_TOO_LARGE')
          tooLarge(name, bytes, saved, limit);
        if (String((error as { code?: string }).code).startsWith('UPLOAD_')) fail();
        throw error;
      }
      if (sink.bytes !== bytes) fail();
      return { sink, named };
    };
    const finishUpload = async (
      { sink, named }: { sink: UploadSink; named: { name: string; mimeType: string } },
      name: string,
      bytes: number,
      saved: boolean,
    ) => {
      let done;
      try {
        done = await sink.finish();
      } catch (error) {
        if ((error as { code?: string }).code === 'UPLOAD_TOO_LARGE')
          tooLarge(name, bytes, saved, limit);
        fail();
      }
      check();
      deliveredSink = sink;
      // Remote resolves this reference to the verified file it received.
      return {
        type: 'file' as const,
        id: crypto.randomUUID(),
        ...named,
        bytes: done.bytes,
        uploadId: done.uploadId,
        sha256: done.sha256,
      };
    };
    // Button exports may answer with a network attachment (form POST, server
    // export). Take that response from the page's own request instead of
    // replaying it; the browser does not save it.
    const networkLimit = limit;
    // Every upload this click started. All but the one a delivered result
    // references are aborted (or discarded, if complete) when the command ends,
    // so a second file never waits out Remote's unclaimed-upload TTL.
    const sinks = new Set<UploadSink>();
    let deliveredSink: UploadSink | undefined;
    const track = (next: UploadSink) => (sinks.add(next), next);
    let sink: BoundedSink | undefined;
    let upload: UploadSink | undefined;
    let uploadName: { name: string; mimeType: string } | undefined;
    const capture =
      mode === 'button' && raw
        ? new ResponseCapture({
            frameId,
            origin,
            raw,
            windowMs: NETWORK_WAIT_MS,
            // Every captured URL, same-origin or the end of a redirect chain on
            // another origin (e.g. a download host), must pass the site rules.
            allowUrl: (url) => siteAccessMode(url) === 'interactive',
            keptInTab: () => keptInTab,
            sink: (meta) => {
              if (meta.declaredBytes !== undefined && meta.declaredBytes > networkLimit)
                tooLarge(meta.name, meta.declaredBytes, false, networkLimit);
              if (!channel) return (sink = new BoundedSink(EXPORT_BYTES));
              const named = (uploadName = uploadMeta(meta.name));
              return (upload = track(
                new UploadSink(
                  () =>
                    channel.begin({
                      ...named,
                      ...(meta.declaredBytes !== undefined ? { size: meta.declaredBytes } : {}),
                    }),
                  refusedContent,
                ),
              ));
            },
          })
        : undefined;
    const activity = new ClickActivity();
    const listener = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
      if (source.tabId !== tabId || source.sessionId) return;
      if (
        kept &&
        method === 'Runtime.bindingCalled' &&
        (params as { name?: unknown; payload?: unknown })?.name === kept.name &&
        (params as { payload?: unknown }).payload === kept.token
      )
        keptInTab = true;
      receipt.event(method, params);
      capture?.event(method, params);
      activity.event(method, params);
    };
    chrome.debugger.onEvent.addListener(listener);
    // Tabs opened by the clicked tab during the command. Chrome lets extensions
    // attach only after such a tab's first request has started, and CDP cannot
    // intercept a request already in flight, so their responses are not capturable.
    let clicking = false;
    let opened: { id: number; at: number; closed: Promise<boolean> } | undefined;
    const onCreated = (tab: chrome.tabs.Tab) => {
      if (clicking && !opened && tab.openerTabId === tabId && tab.id !== undefined)
        // Close it at once while it is still blank: its pending request is then
        // cancelled before the browser can save the file.
        opened = { id: tab.id, at: Date.now(), closed: closeIfBlank(tab.id) };
    };
    const tabEvents = mode === 'button' ? chrome.tabs?.onCreated : undefined;
    tabEvents?.addListener(onCreated);
    // Close only a tab this click opened that has not shown any content yet.
    const closeIfBlank = async (id: number) => {
      try {
        const tab = await chrome.tabs.get(id);
        if (tab.openerTabId !== tabId || !['', 'about:blank'].includes(tab.url ?? '')) return false;
        await chrome.tabs.remove(id);
        return true;
      } catch {
        return false;
      }
    };
    try {
      check();
      if (mode === 'link') {
        if ((await invoke('save')) !== true) fail();
      } else {
        if (capture) {
          await capture.start();
          check();
          capture.arm();
        }
        clicking = true;
        activity.arm();
        await click();
      }
      const started = Date.now();
      let network: CaptureResult | undefined;
      let page: PageStatus | undefined;
      // The page status is read without blocking the loop: while the tab's
      // navigation response is held for capture, a call into the page may not
      // return, and the loop must still see a stalled stream and end.
      let statusCall: Promise<void> | undefined;
      let statusValue: PageStatus | null = null;
      let statusError: unknown;
      while (true) {
        check();
        // A page-built Blob/data URL download (after fetch/XHR, an await or a
        // timer), suppressed in the page. Polled until the first download.
        if (mode === 'button') {
          if (!statusCall)
            statusCall = invoke('status').then(
              (value) => {
                statusValue = value as PageStatus | null;
                statusCall = undefined;
              },
              (error) => {
                statusError = error;
                statusCall = undefined;
              },
            );
          await Promise.race([statusCall, new Promise((resolve) => setTimeout(resolve, 1000))]);
          if (statusError) throw statusError;
          const status = statusValue as PageStatus | null;
          check();
          if (status) {
            if (status.state === 'tooLarge') tooLarge(status.name, status.bytes, false, limit);
            if (status.state !== 'ready' || !Number.isSafeInteger(status.bytes)) fail();
            if (capture?.started || receipt.result) fail();
            page = status;
            break;
          }
        }
        let captured;
        try {
          captured = capture?.result;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'DOWNLOAD_TOO_LARGE') throw error;
          // Stopped while streaming: the bytes read so far are not the file size.
          if (code === 'UPLOAD_TOO_LARGE')
            tooLarge(uploadName?.name, undefined, false, networkLimit);
          fail();
        }
        if (capture?.notFile && !captured) failNotFile();
        if (captured) {
          if (receipt.result) fail();
          network = captured;
          break;
        }
        if (receipt.result) {
          if (capture?.started) fail();
          break;
        }
        const elapsed = Date.now() - started;
        if (mode === 'button' && !capture?.started && !capture?.waiting && !receipt.pending) {
          if (opened && Date.now() - opened.at > NEW_TAB_GRACE_MS) failNewTab(await opened.closed);
          // No sign of a download: fail early instead of waiting for the window.
          if (!activity.pending && activity.idleMs() > (activity.seen ? QUIET_MS : EARLY_MS))
            throw Object.assign(
              new Error(
                'No download started after the click: no file request, attachment or page-built ' +
                  'file appeared. Nothing was shared. Check the page state; do not repeat automatically.',
              ),
              { code: 'DOWNLOAD_NOT_STARTED' },
            );
        }
        // Without interception the blob window applies. With it, keep waiting for
        // a slow server export; a stream in progress is bounded by the command.
        if (elapsed > (capture ? NETWORK_WAIT_MS : BLOB_WAIT_MS) && !capture?.started)
          fail('DOWNLOAD_NOT_CONFIRMED');
        // A response being streamed to Remote: end it when it stops moving.
        if (capture?.started && upload && Date.now() - upload.progressAt > STALL_MS) fail();
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
      // A second file (attachment or browser download) may arrive while the
      // first is finishing: deliver nothing when the click was ambiguous.
      const single = () => {
        try {
          void capture?.result;
        } catch {
          fail();
        }
        if (network && receipt.result) fail();
      };
      if (network && upload) {
        await capture!.stop();
        check();
        single();
        if (network.bytes !== upload.bytes) fail();
        let done;
        try {
          done = await upload.finish();
        } catch (error) {
          if ((error as { code?: string }).code === 'UPLOAD_TOO_LARGE')
            tooLarge(network.name, network.bytes, false, networkLimit);
          fail();
        }
        check();
        single();
        deliveredSink = upload;
        // Remote resolves this reference to the verified file it received.
        return {
          downloaded: true,
          file: {
            type: 'file' as const,
            id: crypto.randomUUID(),
            ...uploadName!,
            bytes: done.bytes,
            uploadId: done.uploadId,
            sha256: done.sha256,
          },
        };
      }
      if (page && channel) {
        if (page.bytes > limit) tooLarge(page.name, page.bytes, false, limit);
        const file = await streamFromPage(page.name, page.bytes, false);
        // A second download or network attachment during the read is ambiguous.
        if (receipt.result || capture?.started) fail();
        return { downloaded: true, file: await finishUpload(file, page.name, page.bytes, false) };
      }
      if (page) {
        if (page.bytes > EXPORT_BYTES) tooLarge(page.name, page.bytes, false);
        // Hand the bytes over in bounded chunks; the page never sends it whole.
        const pageSink = new BoundedSink(EXPORT_BYTES);
        while (pageSink.bytes < page.bytes) {
          const chunk = await invoke('chunk', pageSink.bytes);
          check();
          if (typeof chunk !== 'string' || !chunk) fail();
          const binary = atob(chunk);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          await pageSink.chunk(bytes);
        }
        if (pageSink.overflow || pageSink.bytes !== page.bytes) fail();
        // A second download or network attachment during the read is ambiguous.
        if (receipt.result || capture?.started) fail();
        const file = downloadFile(
          { name: page.name, url: '', guid: '', bytes: page.bytes },
          pageSink.base64(),
        );
        check();
        return { downloaded: true, file };
      }
      if (network) {
        await capture!.stop();
        check();
        single();
        if (!sink || sink.overflow || network.bytes !== sink.bytes)
          tooLarge(network.name, network.bytes, false);
        const data = sink.base64();
        sink = undefined;
        const file = downloadFile(
          { name: network.name, url: '', guid: '', bytes: network.bytes },
          data,
        );
        check();
        return { downloaded: true, file };
      }
      check();
      // Compare inside the extension. Never disclose a different download's
      // Blob URL to a page script, even if that script replaced built-ins.
      if ((await invoke('source')) !== receipt.result!.url) fail();
      check();
      if (channel) {
        const { name, bytes } = receipt.result!;
        const streamed = await streamFromPage(name, bytes, true);
        // A network attachment during the read makes the click ambiguous.
        single();
        if (capture?.started) fail();
        if (href && siteAccessMode(href) !== 'interactive') fail();
        return { downloaded: true, file: await finishUpload(streamed, name, bytes, true) };
      }
      const data = await invoke('read');
      check();
      const file = downloadFile(receipt.result!, data);
      single();
      if (capture?.started) fail();
      if (href && siteAccessMode(href) !== 'interactive') fail();
      check();
      return { downloaded: true, file };
    } finally {
      await capture?.stop();
      for (const each of sinks) if (each !== deliveredSink) each.abort();
      chrome.debugger.onEvent.removeListener(listener);
      tabEvents?.removeListener(onCreated);
      await invoke('discard').catch(() => {});
      await send('Runtime.releaseObject', { objectId: handle }).catch(() => {});
    }
  } finally {
    if (kept) await raw!('Runtime.removeBinding', { name: kept.name }).catch(() => {});
  }
}
