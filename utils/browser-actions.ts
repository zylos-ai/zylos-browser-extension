// Guarded local browser actions used only by the extension-owned loop.
import { actionParams, commandSchema, type Command } from './commands';
import { DOWNLOAD_OPERATION_MS } from './tool-catalog';
import { recordDiagnostic } from './diagnostics';
import { assertSiteAction, recordSiteAccess, SiteAccessDenied } from './site-access';
import {
  abandonTarget,
  createTask,
  currentControl,
  currentGrant,
  execute,
} from './automation/executor';
import { usePageContext, readPageContext } from './page-context';
import {
  browserParams as paramSchemas,
  UNTIMED_METHODS,
  BROWSER_METHODS,
  type BrowserMethod,
} from './tool-catalog';
export { BROWSER_METHODS, type BrowserMethod } from './tool-catalog';

// Retried mutating calls replay their recorded answer instead of clicking twice.
const IDEMPOTENT_METHODS = new Set<BrowserMethod>([
  'recover-control',
  'inspect-recovery-frames',
  'use-current-tab',
  'open',
  'new-tab',
  'switch-tab',
  'close-tab',
  'click',
  'click-and-copy',
  'download-file',
  'hover',
  'double-click',
  'right-click',
  'drag',
  'select',
  'check',
  'back',
  'forward',
  'reload',
  'fill',
  'type',
  'scroll',
  'keypress',
]);
// Refused outright while the task tab sits on a blocklisted page. Leaving the
// page (open / new-tab / switch-tab) stays available. The owner can always stop.
const GUARDED_METHODS = new Set<BrowserMethod>([
  'wait-for-page',
  'snapshot',
  'observe',
  'find',
  'inspect',
  'frames',
  'click',
  'click-and-copy',
  'download-file',
  'network-start',
  'network-stop',
  'network-requests',
  'network-read',
  'hover',
  'double-click',
  'right-click',
  'drag',
  'select',
  'check',
  'back',
  'forward',
  'reload',
  'fill',
  'type',
  'scroll',
  'keypress',
]);
const URL_METHODS = new Set<BrowserMethod>(['open', 'new-tab']);

export const REMOTE_CAPABILITIES = ['agent-loop-v1'];

export class BrowserActionError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message = code, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
function fail(code: string, message = code, details?: unknown): never {
  throw new BrowserActionError(code, message, details);
}

export class IdempotencyCache {
  private queue: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private pending = new Map<string, { signature: string; promise: Promise<unknown> }>();
  private signatures = new Map<string, string>();
  cancel() {
    this.epoch++;
  }
  run(req: Dispatch, work: (assertActive: () => void) => Promise<unknown>): Promise<unknown> {
    const independent = req.method === 'dialog';
    const epoch = this.epoch;
    const id = req.requestId;
    const signature = JSON.stringify([req.method, req.params]);
    if (id) {
      const previous = this.pending.get(id);
      const saved = this.signatures.get(id);
      if ((previous && previous.signature !== signature) || (saved && saved !== signature))
        return Promise.reject(
          new BrowserActionError('REQUEST_ID_CONFLICT', 'requestId belongs to another command'),
        );
      if (previous && req.method === 'download-file')
        return Promise.reject(new BrowserActionError('DOWNLOAD_ALREADY_ATTEMPTED'));
      if (previous)
        return previous.promise.then((value) => ({ ...(value as object), replayed: true }));
    }
    const assertActive = () => {
      if (epoch !== this.epoch) {
        recordDiagnostic('stopped', 'queue_cancelled', { source: 'executor', level: 'warn' });
        fail('STOPPED', 'Command was queued before control was stopped');
      }
    };
    const execute = async () => {
      assertActive();
      try {
        return await work(assertActive);
      } finally {
        if (id && this.map.has(id)) this.signatures.set(id, signature);
      }
    };
    const promise = independent ? execute() : this.queue.catch(() => {}).then(execute);
    if (!independent)
      this.queue = promise.then(
        () => {},
        () => {},
      );
    if (id) {
      this.pending.set(id, { signature, promise });
      void promise.finally(() => this.pending.delete(id)).catch(() => {});
    }
    return promise;
  }

  private map = new Map<string, unknown>();
  constructor(private cap = 200) {}
  get(id: string) {
    if (!this.map.has(id)) return undefined;
    const v = this.map.get(id);
    this.map.delete(id);
    this.map.set(id, v);
    return v;
  }
  set(id: string, value: unknown) {
    this.map.set(id, value);
    while (this.map.size > this.cap) {
      const id = this.map.keys().next().value!;
      this.map.delete(id);
      this.signatures.delete(id);
    }
  }
  get size() {
    return this.map.size;
  }
}

/** Where a brand-new task tab goes: beside the active tab of the last focused normal window. */
async function sourceTab(): Promise<{ tabId: number; windowId: number }> {
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (!win || win.id === undefined || win.incognito)
    return fail('NO_WINDOW', '没有可用的普通浏览器窗口');
  const windowId = win.id;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!tab || tab.id === undefined) return fail('NO_WINDOW', '没有可用的普通浏览器窗口');
  return { tabId: tab.id, windowId };
}

async function startTask(target: string, assertActive: () => void) {
  const source = await sourceTab();
  assertActive();
  const grant = await createTask({
    sourceTabId: source.tabId,
    url: target,
    taskId: crypto.randomUUID(),
    windowId: source.windowId,
  });
  const control = currentControl();
  return {
    started: true,
    tabId: grant?.id ?? control?.tabId ?? null,
    url: target,
    sessionId: control?.sessionId ?? null,
  };
}

export type Dispatch = {
  method: string;
  params: Record<string, unknown>;
  requestId?: string;
  deadline?: number;
  /** Agent per-action override of the default budget. */
  timeoutMs?: number;
  keyId: string;
};

export function dispatch(
  req: Dispatch,
  idem: IdempotencyCache,
  onStart?: () => void,
  onExecute?: () => void,
  beforeInput?: () => void,
): Promise<unknown> {
  return idem.run(req, (assertActive) => {
    onStart?.();
    // An Agent timeoutMs (validated by the decision schema) replaces only the
    // default budget; explicit deadlines and untimed methods are unaffected.
    const fallback = typeof req.deadline === 'number' ? undefined : defaultTimeout(req.method);
    const timeoutMs = fallback === undefined ? undefined : (req.timeoutMs ?? fallback);
    if (timeoutMs === undefined)
      return dispatchNow(req, idem, assertActive, onExecute, beforeInput);
    return withOperationTimeout(req.method, timeoutMs, (deadline) =>
      dispatchNow({ ...req, deadline }, idem, assertActive, onExecute, beforeInput),
    );
  });
}

// Agent task actions carry no caller deadline. A Chrome promise that never
// settles (debugger, scripting, webNavigation) after a re-render must still end
// as ordinary round evidence, so each such operation gets a bounded budget.
// Captures may legitimately take a while on heavy pages; a text read should not.
// Recovery and current-tab adoption keep their own lease/consent lifecycles.
export const OPERATION_TIMEOUT_MS: Partial<Record<string, number | null>> = {
  observe: 60_000,
  screenshot: 60_000,
  snapshot: 60_000,
  'wait-for-page': 60_000,
  'read-page': 30_000,
  // A button export may wait for a slow server response (see NETWORK_WAIT_MS),
  // and a large file streams for as long as bytes keep arriving (STALL_MS).
  'download-file': DOWNLOAD_OPERATION_MS,
  ...Object.fromEntries(UNTIMED_METHODS.map((method) => [method, null])),
};
const DEFAULT_OPERATION_TIMEOUT_MS = 60_000;
function defaultTimeout(method: string) {
  const value = Object.hasOwn(OPERATION_TIMEOUT_MS, method)
    ? OPERATION_TIMEOUT_MS[method]
    : DEFAULT_OPERATION_TIMEOUT_MS;
  return value ?? undefined;
}
function withOperationTimeout<T>(
  method: string,
  timeoutMs: number,
  work: (deadline: number) => Promise<T>,
): Promise<T> {
  const timeout = () =>
    new BrowserActionError(
      'OPERATION_TIMEOUT',
      `${method} did not finish within ${timeoutMs / 1000}s. Its effect is uncertain; observe again before deciding. Do not blindly repeat input.`,
      { timeoutMs },
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work(Date.now() + timeoutMs).catch((error) => {
      throw (error as { code?: string })?.code === 'COMMAND_EXPIRED' ? timeout() : error;
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // A hung debugger call may be stuck on a stale target; start the next one clean.
        if (method !== 'read-page') abandonTarget();
        reject(timeout());
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function dispatchNow(
  req: Dispatch,
  idem: IdempotencyCache,
  assertActive: () => void,
  onExecute?: () => void,
  beforeInput?: () => void,
): Promise<unknown> {
  const method = req.method as BrowserMethod;
  const schema = Object.hasOwn(paramSchemas, method) ? paramSchemas[method] : undefined;
  if (!schema) fail('UNKNOWN_METHOD', `unknown browser action ${req.method}`);

  const parsed = schema.safeParse(req.params ?? {});
  if (!parsed.success)
    fail(
      'BAD_PARAMS',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; '),
    );
  const params = parsed.data as Record<string, unknown>;
  if (Object.hasOwn(actionParams, req.method)) {
    const command = commandSchema.safeParse({ op: req.method, ...params });
    if (!command.success) fail('BAD_PARAMS', command.error.issues.map((i) => i.message).join('; '));
  }

  // An explicit deadline keeps its COMMAND_EXPIRED semantics; dispatch() supplies
  // a bounded default (OPERATION_TIMEOUT) when the caller gave none.
  const deadline = typeof req.deadline === 'number' ? req.deadline : Infinity;
  if (Date.now() > deadline) fail('COMMAND_EXPIRED');

  // A DOM read does not acquire control or resume a CDP preview.
  if (method === 'read-page')
    return readPageContext(params.contextId as string, params, assertActive);

  if (req.requestId && IDEMPOTENT_METHODS.has(method)) {
    const prior = idem.get(req.requestId);
    if (prior !== undefined && method === 'download-file') fail('DOWNLOAD_ALREADY_ATTEMPTED');
    if (prior !== undefined) return { ...(prior as object), replayed: true };
  }

  const target = URL_METHODS.has(method) ? params.url : currentGrant()?.url;
  if (typeof target === 'string' && (URL_METHODS.has(method) || GUARDED_METHODS.has(method))) {
    try {
      assertSiteAction(target, method);
    } catch (error) {
      await recordSiteAccess(target, method, false);
      const denied = new BrowserActionError(
        (error as { code?: string })?.code || 'BLOCKED_URL',
        (error as { message?: string })?.message || 'Site access denied',
        { url: target },
      );
      if (error instanceof SiteAccessDenied) denied.cause = error;
      throw denied;
    }
    await recordSiteAccess(target, method, true);
  }

  // Only actual execution may resume a completed preview. Cache replays and
  // rejected requests must not restart its stream or change its terminal state.
  if (method === 'download-file') {
    if (!req.requestId || !beforeInput) fail('DOWNLOAD_DISABLED');
    beforeInput();
    // Reserve before input. Even a timeout may follow a completed download.
    idem.set(req.requestId, { attempted: true });
  }
  onExecute?.();
  let result: unknown;
  switch (method) {
    case 'use-current-tab':
      result = await usePageContext(params.contextId as string, assertActive);
      break;
    case 'open':
      result = currentControl()
        ? await execute(commandSchema.parse({ op: 'open', url: params.url }), deadline)
        : await startTask(params.url as string, assertActive);
      break;
    default:
      if (
        method === 'fill' ||
        method === 'type' ||
        method === 'click-and-copy' ||
        method === 'download-file'
      ) {
        result = await execute(
          commandSchema.parse({ op: method, ...params }) as Command,
          deadline,
          {
            beforeInput: () => {
              assertActive();
              beforeInput?.();
            },
          },
        );
      } else {
        result = await execute(
          commandSchema.parse({ op: method, ...params }) as Command,
          deadline,
          {
            beforeTabAction: () => {
              assertActive();
              beforeInput?.();
            },
          },
        );
      }
  }

  if (method !== 'download-file' && req.requestId && IDEMPOTENT_METHODS.has(method))
    idem.set(req.requestId, result);
  return result ?? null;
}
