import prepareExport from './injected/export-file.js?raw';
import { IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, attachmentSchema } from '../attachments';
import { mimeTypeForName } from '../file-attachments';
import { looksLikeSecret, pageOrigin } from './network-observation';
import { siteAccessMode } from '../site-access';
import { otpSecrets, passwordSecrets } from '../otp-secrets';
import type { Send } from './frames';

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
function tooLarge(name: unknown, bytes: number, saved: boolean): never {
  const label =
    typeof name === 'string' && SAFE_NAME.test(name) && !looksLikeSecret(name)
      ? JSON.stringify(name)
      : 'The file';
  throw Object.assign(
    new Error(
      `${label} is ${bytes} bytes, above the ${EXPORT_BYTES}-byte delivery limit, and was not shared.` +
        (saved ? ' The browser may keep the local download.' : ' Nothing was saved.') +
        ' Tell the owner and ask for a smaller export. Do not retry automatically.',
    ),
    { code: 'DOWNLOAD_TOO_LARGE' },
  );
}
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
    if (params.receivedBytes > EXPORT_BYTES) this.oversize = true;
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
  get result() {
    if (this.invalid) fail();
    if (this.done && this.started && (this.oversize || this.started.bytes > EXPORT_BYTES))
      tooLarge(this.started.name, this.started.bytes, true);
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
  const monitor = await send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: prepareExport,
    objectGroup: 'coco-browser',
    arguments: [{ value: mode }, { value: EXPORT_BYTES }, { value: origin }, { value: href }],
    awaitPromise: true,
  });
  const handle = monitor.result?.objectId;
  if (!monitor.exceptionDetails && typeof monitor.result?.value === 'string') {
    let report: { tooLarge?: unknown; name?: unknown } = {};
    try {
      report = JSON.parse(monitor.result.value);
    } catch {}
    if (Number.isSafeInteger(report.tooLarge) && (report.tooLarge as number) > EXPORT_BYTES)
      tooLarge(report.name, report.tooLarge as number, false);
  }
  if (monitor.exceptionDetails || !handle) fail();
  const invoke = async (op: string) => {
    const response = await send('Runtime.callFunctionOn', {
      objectId: handle,
      functionDeclaration: 'function(op){return this(op)}',
      arguments: [{ value: op }],
      returnByValue: true,
      awaitPromise: true,
      ...(op === 'save' ? { userGesture: true } : {}),
    });
    if (response.exceptionDetails) fail();
    return response.result?.value;
  };
  const receipt = new DownloadReceipt(frameId, origin);
  const listener = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (source.tabId === tabId && !source.sessionId) receipt.event(method, params);
  };
  chrome.debugger.onEvent.addListener(listener);
  try {
    check();
    if (mode === 'link') {
      if ((await invoke('save')) !== true) fail();
    } else await click();
    const deadline = Date.now() + 20000;
    while (!receipt.result) {
      check();
      if (Date.now() > deadline) fail('DOWNLOAD_NOT_CONFIRMED');
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    check();
    // Compare inside the extension. Never disclose a different download's
    // Blob URL to a page script, even if that script replaced built-ins.
    if ((await invoke('source')) !== receipt.result.url) fail();
    check();
    const data = await invoke('read');
    check();
    const file = downloadFile(receipt.result, data);
    if (href && siteAccessMode(href) !== 'interactive') fail();
    check();
    return { downloaded: true, file };
  } finally {
    chrome.debugger.onEvent.removeListener(listener);
    await invoke('discard').catch(() => {});
    await send('Runtime.releaseObject', { objectId: handle }).catch(() => {});
  }
}
