// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const executor = vi.hoisted(() => ({
  createTask: vi.fn(),
  release: vi.fn(async () => {}),
  abandonTarget: vi.fn(),
  completeTask: vi.fn(async () => {}),
  lastControlEndReason: vi.fn(() => 'recovery_failed'),
  currentControl: vi.fn(
    (): null | {
      sessionId: string;
      tabId: number;
      tabIds: number[];
      windowId?: number;
      phase: 'ready' | 'paused' | 'finished';
    } => null,
  ),
  currentGrant: vi.fn((): null | { url: string; title: string } => null),
  browserPageVersion: vi.fn(() => 'page-1'),
  controlLossRevision: vi.fn(() => 0),
  sensitiveTargetState: vi.fn(
    async (_: unknown): Promise<'present' | 'gone' | 'lost'> => 'present',
  ),
  diagnosticNavigationRevision: vi.fn(() => 0),
  execute: vi.fn(async (c: { op: string }, _deadline: number) => ({ ran: c.op })),
  onState: vi.fn(),
  initializeExecutor: vi.fn(),
  networkObservationState: vi.fn(),
  setNetworkObservationAllowed: vi.fn(),
  stopNetworkObservation: vi.fn(),
  configureControlRecovery: vi.fn((_hooks: any) => {}),
  revokeAutomaticRemoval: vi.fn(),
  abortControlRecovery: vi.fn(),
  revealTask: vi.fn(async () => {}),
}));
vi.mock('../../utils/automation/executor', () => executor);
vi.mock('../../utils/automation/task-lifecycle', () => ({ recoverTasks: vi.fn(async () => {}) }));
vi.mock('../../utils/browser-round', () => ({
  runBrowserRound: async (actions: any[], call: any, active: () => void, id: string) => {
    const results = [];
    for (const action of actions) {
      active();
      try {
        const outcome = await call(action.method, action.params, id, action.timeoutMs);
        results.push(
          action.method === 'download-file'
            ? { method: action.method, status: 'success', result: outcome }
            : outcome,
        );
      } catch (error: any) {
        // Like the real round: a refused field is a result, not a lost round.
        if (!['SENSITIVE_INPUT', 'DOWNLOAD_DISABLED'].includes(error?.code)) throw error;
        results.push({ method: action.method, status: 'error', error: { code: error.code } });
      }
    }
    active();
    return {
      results,
      observation: { page: 'fresh state' },
      failed: false,
      mode: actions[0]?.method === 'read-page' ? 'reading' : 'operating',
    };
  },
}));
vi.mock('../../utils/messages', () => ({ isPanelSender: () => true }));

import { startRemoteBackground } from '../../entrypoints/background/remote';
import { PREVIEW_PORT } from '../../utils/live-preview';
import { REMOTE_SUBPROTOCOL, remoteRequestSchema, type ChatEntry } from '../../utils/remote';

type Handler = (m: unknown, s: unknown, r: (v: unknown) => void) => boolean;
let internal: Handler;
let sockets: Socket[];
let storage: Record<string, unknown>;
let broadcasts: unknown[];
const KEY = 'a'.repeat(64);

class Socket {
  static OPEN = 1;
  readyState = 0;
  frames: Record<string, unknown>[] = [];
  onopen?: () => void;
  onclose?: (ev: { code: number }) => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(raw: string) {
    this.frames.push(JSON.parse(raw));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  last(type: string) {
    return [...this.frames].reverse().find((f) => f.type === type);
  }
}

const toDraft = (value: unknown) => {
  const m = value as { type?: string; text?: string; attachments?: unknown[] };
  if (m.type !== 'remote-chat-send' || !('text' in m)) return value;
  const { text, attachments = [], ...rest } = m;
  return { ...rest, message: { role: 'user', content: [{ type: 'text', text }, ...attachments] } };
};
let messageHandlers: Handler[] = [];
const ask = (m: unknown) =>
  new Promise<{ ok: boolean; value?: Record<string, unknown>; error?: string }>((resolve) =>
    internal(toDraft(m), {}, (v) => resolve(v as never)),
  );
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sockets = [];
  broadcasts = [];
  messageHandlers = [];
  storage = {
    remoteConfig: { relayUrl: 'wss://agent.example/browser-remote/ext', key: KEY, enabled: true },
  };
  executor.currentControl.mockReturnValue(null);
  executor.createTask.mockReset();
  executor.currentGrant.mockReturnValue(null);
  executor.completeTask.mockImplementation(async () => {
    executor.currentControl.mockReturnValue(null);
    executor.currentGrant.mockReturnValue(null);
  });
  executor.execute.mockReset().mockImplementation(async (c: { op: string }) => ({ ran: c.op }));
  vi.stubGlobal('WebSocket', Socket);
  let id = 0;
  vi.stubGlobal('crypto', {
    randomUUID: () => `11111111-1111-4111-8111-${String(++id).padStart(12, '0')}`,
    subtle: { digest: async () => new Uint8Array(32).fill(0xab).buffer },
  });
  vi.stubGlobal('chrome', {
    runtime: {
      getManifest: () => ({ version: '0.17.0' }),
      getContexts: vi.fn(async () => []),
      id: 'x'.repeat(32),
      getURL: (path: string) => `chrome-extension://${'x'.repeat(32)}/${path}`,
      onConnect: { addListener: vi.fn() },
      sendMessage: vi.fn(async (m: unknown) => {
        broadcasts.push(m);
      }),
      onMessage: {
        addListener: (h: Handler) => {
          messageHandlers.push(h);
          internal = h;
        },
      },
    },
    storage: {
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      local: {
        setAccessLevel: vi.fn(async () => {}),
        get: vi.fn(async (keys: string[]) =>
          Object.fromEntries(keys.filter((k) => k in storage).map((k) => [k, storage[k]])),
        ),
        set: vi.fn(async (obj: Record<string, unknown>) => Object.assign(storage, obj)),
        remove: vi.fn(async (key: string) => {
          delete storage[key];
        }),
      },
    },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    action: {
      setPopup: vi.fn(async () => {}),
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      openPopup: vi.fn(async () => {}),
      onClicked: { addListener: vi.fn() },
    },
    sidePanel: { setPanelBehavior: vi.fn(async () => {}), open: vi.fn(async () => {}) },
    windows: { getLastFocused: vi.fn(async () => ({ id: 1, incognito: false })) },
    debugger: { onEvent: { addListener: vi.fn() }, sendCommand: vi.fn(async () => {}) },
    webNavigation: { getFrame: vi.fn() },
    tabs: {
      query: vi.fn(async () => [{ id: 3, windowId: 1 }]),
      get: vi.fn(async (tabId: number) => ({
        id: tabId,
        windowId: 1,
        url: 'https://example.com/login',
      })),
      onRemoved: { addListener: vi.fn() },
    },
  });
});
afterEach(async () => {
  // Confirmation state is module-wide: never leak a pending request or grant.
  (chrome as any).scripting ??= { executeScript: async () => [] };
  (await import('../../utils/sensitive-auth')).sensitiveAuth.invalidateAll('test-reset');
  // Drain queued browser UI cleanup before replacing the extension globals.
  await (await import('../../utils/sensitive-popup')).hideSensitivePopup(7);
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function bootConnected(
  attachments = false,
  interrupt = false,
  steering = true,
  resume = false,
  controlRecovery = false,
  frameSelection = false,
  agentStart = false,
  taskAppend = false,
) {
  startRemoteBackground();
  await flush();
  const ws = sockets[0]!;
  ws.open();
  ws.receive({
    type: 'ready',
    capabilities: [
      'agent-loop-v1',
      'browser-instance-v1',
      'agent-message-v2',
      ...(agentStart ? ['agent-task-start-v1'] : []),
      ...(taskAppend ? ['agent-task-append-v1'] : []),
      ...(attachments ? ['attachments-v1'] : []),
      ...(interrupt ? ['agent-interrupt-v1'] : []),
      ...(steering ? ['agent-input-v1'] : []),
      ...(resume ? ['task-resume-v1'] : []),
      ...(controlRecovery ? ['recovery-judgment-v1'] : []),
      ...(frameSelection ? ['recovery-frame-selection-v1'] : []),
    ],
    endpointId: `abababababab.${storage.remoteBrowserId}`,
    ...(resume
      ? {
          runtimeEpoch: ws.last('hello')!.runtimeEpoch,
          recoveryWindowMs: 120000,
          resume: { status: 'fresh' },
        }
      : {}),
  });
  await flush();
  return ws;
}

const selectPage = async (ws: Socket) => {
  const request = await begin(ws);
  await respond(ws, request, {
    kind: 'actions',
    actions: [{ method: 'open', params: { url: 'https://example.com' } }],
  });
  return ws.last('agent-request')!;
};
const state = async () => (await ask({ type: 'remote-state' })).value!;
/** Let wall-clock time pass on a healthy (pinged) transport. */
const idle = async (ws: Socket, ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 5000) {
    ws.receive({ type: 'ping', ts: elapsed });
    await vi.advanceTimersByTimeAsync(Math.min(5000, ms - elapsed));
  }
};
const begin = async (ws: Socket, text = 'Read this page') => {
  expect((await ask({ type: 'remote-chat-send', text })).ok).toBe(true);
  return ws.last('agent-request')!;
};
const respond = async (
  ws: Socket,
  request: Record<string, unknown>,
  decision: unknown,
  id = 1,
  inputId?: string,
) => {
  ws.receive({
    type: 'req',
    id,
    method: 'agent-decision',
    params: { id: request.id, decision, ...(inputId ? { inputId } : {}) },
  });
  await flush();
};

describe('decision transport background', () => {
  it('an ordinary toolbar click opens the sidebar for its window', async () => {
    await bootConnected();
    expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({
      openPanelOnActionClick: false,
    });
    const clicked = vi.mocked(chrome.action.onClicked.addListener).mock.calls[0]![0];
    clicked({ id: 7, windowId: 3 } as chrome.tabs.Tab);
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ windowId: 3 });
    expect(chrome.action.openPopup).not.toHaveBeenCalled();
  });

  it('启动时把本地存储限制为仅扩展可信上下文可读', async () => {
    await bootConnected();
    expect(chrome.storage.local.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: 'TRUSTED_CONTEXTS',
    });
  });

  it('keeps network observation off for existing configurations and resets it on recipient change', async () => {
    await bootConnected();
    expect((await state()).networkObservationEnabled).toBe(false);
    expect(executor.setNetworkObservationAllowed).toHaveBeenLastCalledWith(false);
    expect((await ask({ type: 'remote-network-set-enabled', enabled: true })).ok).toBe(true);
    expect(executor.setNetworkObservationAllowed).toHaveBeenLastCalledWith(true);
    expect(
      (await ask({ type: 'remote-save', relayUrl: 'wss://other.example/ext', key: KEY })).ok,
    ).toBe(true);
    expect((await state()).networkObservationEnabled).toBe(false);
    expect(executor.setNetworkObservationAllowed).toHaveBeenLastCalledWith(false);
  });
  it('saves only the active exact origin and reads back the effective mode', async () => {
    await bootConnected();
    const url = 'https://example.com:8443/billing?private=1';
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([{ id: 3, windowId: 1, url } as chrome.tabs.Tab]);
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({
      documentId: 'first-doc',
      url,
    } as any);
    const site = await ask({ type: 'remote-current-site', windowId: 1 });
    expect(site.value).toMatchObject({
      target: { origin: 'https://example.com:8443' },
      mode: 'denied',
    });
    expect(JSON.stringify(site.value)).not.toContain('private');
    const target = site.value!.target as { origin: string };
    expect(
      (
        await ask({
          type: 'remote-current-site-grant',
          target,
          mode: 'interactive',
          durationMinutes: 1440,
        })
      ).ok,
    ).toBe(true);
    expect((await ask({ type: 'remote-current-site', windowId: 1 })).value?.mode).toBe(
      'interactive',
    );
    expect(
      (
        await ask({
          type: 'remote-current-site-grant',
          target,
          mode: 'denied',
          durationMinutes: 1440,
        })
      ).ok,
    ).toBe(true);
    expect((await ask({ type: 'remote-current-site', windowId: 1 })).value?.mode).toBe('denied');
    expect(storage.siteAccess).toMatchObject({
      grants: [{ origin: 'https://example.com:8443', mode: 'denied' }],
    });
    // The site rule no longer carries password/key/OTP permission.
    expect(
      remoteRequestSchema.safeParse({
        type: 'remote-current-site-grant',
        target,
        mode: 'interactive',
        durationMinutes: 1440,
        allowSensitive: true,
      }).success,
    ).toBe(false);
    // Credential entry is a separate exact-origin permission: ≤30 days or long-term (null).
    expect(
      remoteRequestSchema.safeParse({
        type: 'remote-site-credential-grant',
        target,
        origin: target.origin,
        durationMinutes: null,
      }).success,
    ).toBe(true);
    for (const malformed of [
      { origin: target.origin },
      { origin: target.origin, durationMinutes: 43201 },
      { origin: 'https://example.com:8443/billing', durationMinutes: 1440 },
    ])
      expect(
        remoteRequestSchema.safeParse({
          type: 'remote-site-credential-grant',
          target,
          ...malformed,
        }).success,
      ).toBe(false);
    for (const invalid of [
      { origin: 'https://other.example', durationMinutes: 1440 },
      { origin: 'https://example.com', durationMinutes: 1440 },
    ])
      expect((await ask({ type: 'remote-site-credential-grant', target, ...invalid })).ok).toBe(
        false,
      );
    expect(
      (
        await ask({
          type: 'remote-site-credential-grant',
          target,
          origin: target.origin,
          durationMinutes: 10080,
        })
      ).ok,
    ).toBe(true);
    // The site rule is untouched: still denied, so the permission has no effect yet.
    expect((await ask({ type: 'remote-current-site', windowId: 1 })).value?.mode).toBe('denied');
    expect(storage.siteAccess).toMatchObject({
      grants: [{ origin: 'https://example.com:8443', mode: 'denied' }],
      credentials: [{ origin: 'https://example.com:8443' }],
    });
    expect((storage.siteAccess as any).grants[0]).not.toHaveProperty('allowOtp');
    const [entry] = (storage.siteAccess as any).credentials;
    expect(entry.expiresAt - entry.createdAt).toBe(10080 * 60_000);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it('stops the task when a current-site grant shortens a rule or narrows the origin root', async () => {
    await bootConnected();
    // The default billing rule denies this page while the origin root is interactive.
    const url = 'https://example.com/billing';
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([{ id: 3, windowId: 1, url } as chrome.tabs.Tab]);
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({ documentId: 'doc', url } as any);
    const site = await ask({ type: 'remote-current-site', windowId: 1 });
    expect(site.value?.mode).toBe('denied');
    const target = site.value!.target;
    const save = async (mode: string, durationMinutes: number | null) => {
      executor.release.mockClear();
      expect(
        (await ask({ type: 'remote-current-site-grant', target, mode, durationMinutes })).ok,
      ).toBe(true);
      return executor.release.mock.calls.length > 0;
    };
    // Read-only widens the page but narrows the interactive origin root.
    expect(await save('read-only', 1440)).toBe(true);
    // Longer or equal expiry widens; a shorter one cuts the current rule short.
    expect(await save('read-only', 10080)).toBe(false);
    expect(await save('read-only', 10080)).toBe(false);
    expect(await save('read-only', 1440)).toBe(true);
    // Permanent never shortens; an expiring rule replacing a permanent one does.
    expect(await save('read-only', null)).toBe(false);
    expect(await save('interactive', 43200)).toBe(true);
    expect(await save('interactive', null)).toBe(false);
    expect(await save('read-only', null)).toBe(true);
  });

  it('loads a legacy OTP rule and treats replacing it from the sidebar as narrowing', async () => {
    const now = Date.now();
    storage.siteAccess = {
      binding: 'wss://agent.example/browser-remote/ext|abababababab',
      audit: [],
      grants: [
        {
          id: crypto.randomUUID(),
          origin: 'https://example.com',
          mode: 'interactive',
          createdAt: now - 1000,
          expiresAt: now + 86400_000,
          allowOtp: true,
        },
      ],
    };
    await bootConnected();
    expect(((await state()).siteAccess as any).grants).toMatchObject([{ allowOtp: true }]);
    const url = 'https://example.com/verify';
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([{ id: 3, windowId: 1, url } as chrome.tabs.Tab]);
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({ documentId: 'doc', url } as any);
    const target = (await ask({ type: 'remote-current-site', windowId: 1 })).value!.target;
    executor.release.mockClear();
    expect(
      (
        await ask({
          type: 'remote-current-site-grant',
          target,
          mode: 'interactive',
          durationMinutes: 43200,
        })
      ).ok,
    ).toBe(true);
    // Longer interactive access, but the legacy OTP permission is dropped.
    expect(executor.release).toHaveBeenCalledWith(true, false, 'consent_changed');
    expect(((await state()).siteAccess as any).grants[0]).not.toHaveProperty('allowOtp');
  });

  it('refuses a current-site change when cleanup lands on another document', async () => {
    await bootConnected();
    const url = 'https://example.com/billing';
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([{ id: 3, windowId: 1, url } as chrome.tabs.Tab]);
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({
      documentId: 'first-doc',
      url,
    } as any);
    const site = await ask({ type: 'remote-current-site', windowId: 1 });
    // Widening skips cleanup; narrowing an existing grant runs it.
    await ask({
      type: 'remote-current-site-grant',
      target: site.value!.target,
      mode: 'interactive',
      durationMinutes: 1440,
    });
    executor.release.mockImplementationOnce(async () => {
      vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({
        documentId: 'replacement-doc',
        url,
      } as any);
    });
    expect(
      await ask({
        type: 'remote-current-site-grant',
        target: site.value!.target,
        mode: 'read-only',
        durationMinutes: 1440,
      }),
    ).toMatchObject({ ok: false, error: 'ui.error.currentSiteChanged' });
    expect((await ask({ type: 'remote-current-site', windowId: 1 })).value?.mode).toBe(
      'interactive',
    );
  });

  it('re-arms a thirty-day rule without early release and never schedules permanent expiry', async () => {
    await bootConnected();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const start = Date.now();
    const long = await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'interactive',
      durationMinutes: 43200,
    });
    expect(long.ok).toBe(true);
    const early = timers.mock.calls.find(([, delay]) => delay === 2_147_483_647)!;
    expect(early).toBeDefined();
    const releases = executor.release.mock.calls.length;
    vi.setSystemTime(start + 2_147_483_647);
    (early[0] as () => void)();
    await flush();
    expect(executor.release).toHaveBeenCalledTimes(releases);
    const remainder = 30 * 86400_000 - 2_147_483_647;
    const final = timers.mock.calls.find(([, delay]) => delay === remainder)!;
    expect(final).toBeDefined();
    vi.setSystemTime(start + 30 * 86400_000);
    (final[0] as () => void)();
    await flush();
    expect(executor.release.mock.calls.length).toBeGreaterThan(releases);
    timers.mockClear();
    const permanent = await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'read-only',
      durationMinutes: null,
    });
    expect(permanent.ok).toBe(true);
    expect((permanent.value!.siteAccess as any).grants[0].expiresAt).toBeNull();
    expect(timers.mock.calls.some(([, delay]) => delay === 2_147_483_647 || delay === 0)).toBe(
      false,
    );
  });

  it('resets access rules only through the panel mutation path and releases control', async () => {
    await bootConnected();
    await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'denied',
      durationMinutes: 15,
    });
    await ask({
      type: 'remote-site-access-default',
      id: 'billing',
      enabled: false,
      mode: 'denied',
    });
    const result = await ask({ type: 'remote-site-access-reset' });
    expect(result.ok).toBe(true);
    expect((result.value!.siteAccess as any).grants).toEqual([]);
    expect(
      (result.value!.siteAccess as any).defaults.find((rule: any) => rule.id === 'billing').enabled,
    ).toBe(true);
    expect(executor.release).toHaveBeenCalled();
  });
  it('configures default access rules from the panel and resets them on recipient change', async () => {
    await bootConnected();
    const current = (await state()).siteAccess as any;
    const billing = current.defaults.find(
      (rule: any) => rule.kind === 'url-regex' && rule.pattern.includes('billing'),
    );
    expect(billing).toBeDefined();
    const changed = await ask({
      type: 'remote-site-access-default',
      id: billing.id,
      enabled: false,
      mode: 'denied',
    });
    expect(changed.ok).toBe(true);
    expect(
      (changed.value!.siteAccess as any).defaults.find((rule: any) => rule.id === billing.id)
        .enabled,
    ).toBe(false);
    await ask({ type: 'remote-save', relayUrl: 'wss://other.example/ext', key: KEY });
    expect(
      ((await state()).siteAccess as any).defaults.find((rule: any) => rule.id === billing.id)
        .enabled,
    ).toBe(true);
  });

  it('stores panel site grants, expires control and denies remote grant requests', async () => {
    const ws = await bootConnected();
    const grant = await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'read-only',
      durationMinutes: 5,
    });
    expect(grant.ok).toBe(true);
    expect((grant.value!.siteAccess as any).grants).toMatchObject([
      { origin: 'https://example.com', mode: 'read-only' },
    ]);
    ws.receive({
      type: 'req',
      id: 970,
      method: 'remote-site-access-grant',
      params: { origin: 'https://other.example', mode: 'interactive', durationMinutes: 60 },
    });
    await flush();
    expect(ws.frames.findLast((frame) => frame.id === 970)).toMatchObject({
      type: 'error',
      code: 'UNKNOWN_METHOD',
    });
    const releases = executor.release.mock.calls.length;
    executor.release.mockRejectedValueOnce(new Error('fixture detach failure'));
    await vi.advanceTimersByTimeAsync(300001);
    expect(executor.release.mock.calls.length).toBeGreaterThan(releases);
    expect(((await state()).siteAccess as any).grants[0].expiresAt).toBeLessThan(Date.now());
  });

  it('no longer accepts OTP/password flags on site rules and keeps credential entry panel-only', async () => {
    const ws = await bootConnected();
    for (const flag of [{ allowOtp: true }, { allowPassword: true }])
      expect(
        remoteRequestSchema.safeParse({
          type: 'remote-site-access-grant',
          origin: 'https://example.com',
          mode: 'interactive',
          durationMinutes: 1440,
          ...flag,
        }).success,
      ).toBe(false);
    expect(((await state()).siteAccess as any).grants).toHaveLength(0);
    for (const [id, method, params] of [
      [971, 'remote-site-credential-grant', { origin: 'https://example.com', durationMinutes: 60 }],
      [972, 'remote-site-credential-revoke', { id: crypto.randomUUID() }],
      [973, 'remote-site-credential-add', { origin: 'https://example.com', durationMinutes: 60 }],
    ] as const) {
      ws.receive({ type: 'req', id, method, params });
      await flush();
      expect(ws.frames.findLast((frame) => frame.id === id)).toMatchObject({
        type: 'error',
        code: 'UNKNOWN_METHOD',
      });
    }
    expect(((await state()).siteAccess as any).credentials).toHaveLength(0);
  });

  it('revokes site permissions before a recipient change and retains them for unchanged settings', async () => {
    await bootConnected();
    await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'interactive',
      durationMinutes: 15,
    });
    await ask({
      type: 'remote-save',
      relayUrl: 'wss://agent.example/browser-remote/ext',
      key: KEY,
    });
    expect(((await state()).siteAccess as any).grants).toHaveLength(1);
    await ask({ type: 'remote-save', relayUrl: 'wss://other.example/ext', key: KEY });
    expect(((await state()).siteAccess as any).grants).toEqual([]);
  });

  it('retains consented transport fault evidence after collection expires and clears it explicitly', async () => {
    const ws = await bootConnected();
    await ask({ type: 'remote-detailed-set-enabled', enabled: true });
    const capture = (await state()).detailedDiagnostics as any;
    await ask({
      type: 'remote-detailed-event',
      consent: capture.consent,
      event: {
        kind: 'console',
        level: 'info',
        at: Date.now(),
        text: 'before transport loss',
        truncated: false,
      },
    });
    ws.serverClose(1006);
    const frozen = (await state()).detailedDiagnostics as any;
    expect(frozen.exportConsent).not.toBe(capture.consent);
    expect(frozen.frozenAt).toEqual(expect.any(Number));
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    const expired = (await state()).detailedDiagnostics as any;
    expect(expired.enabled).toBe(false);
    expect(expired.exportConsent).toBeTruthy();
    const preview = await ask({ type: 'remote-detailed-preview', consent: expired.exportConsent });
    expect(preview.ok).toBe(true);
    expect(JSON.stringify(preview.value)).toContain('control-lost');
    expect(
      (
        await ask({
          type: 'remote-detailed-event',
          consent: capture.consent,
          event: {
            kind: 'console',
            level: 'info',
            at: Date.now(),
            text: 'after expiry',
            truncated: false,
          },
        })
      ).value,
    ).toEqual({ accepted: false });
    await ask({ type: 'remote-detailed-set-enabled', enabled: false });
    expect(
      (await ask({ type: 'remote-detailed-preview', consent: expired.exportConsent })).ok,
    ).toBe(false);
  });
  const startInput = {
    requestId: '22222222-2222-4222-8222-222222222222',
    prompt: 'Inspect the task page',
    url: 'https://example.com/',
  };
  const requestStart = async (ws: Socket, params = startInput, id = 900) => {
    ws.receive({ type: 'req', id, method: 'task.start', params });
    await flush();
    return ws.frames.findLast((frame) => frame.id === id);
  };
  const taskStartSetup = async (interrupt = false, resume = false, attachments = false) => {
    const ws = await bootConnected(attachments, interrupt, true, resume, false, false, true);
    chrome.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 1,
      status: 'complete',
      url: 'https://example.com/',
    })) as any;
    chrome.windows.get = vi.fn(async () => ({ id: 1 })) as any;
    chrome.webNavigation = {
      getFrame: vi.fn(async () => ({
        documentId: 'task-document',
        url: 'https://example.com/',
      })),
    } as any;
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 20,
        tabIds: [20],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    await ask({ type: 'remote-agent-start-set-enabled', enabled: true });
    return ws;
  };
  it('requires explicit session permission and negotiated agent-start support', async () => {
    const ws = await bootConnected(false, false, true, false, false, false, true);
    expect(await requestStart(ws)).toMatchObject({ type: 'error', code: 'TASK_START_DISABLED' });
    expect(executor.createTask).not.toHaveBeenCalled();
    expect((await state()).agentStartEnabled).toBe(false);
  });
  it('starts an owned task once and replays the same task result', async () => {
    const ws = await taskStartSetup();
    const first = await requestStart(ws);
    expect(first).toMatchObject({
      type: 'resp',
      result: { requestId: startInput.requestId, status: 'started' },
    });
    expect(executor.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 3, windowId: 1, url: startInput.url }),
    );
    const taskId = (first!.result as any).taskId;
    expect(ws.last('agent-request')).toMatchObject({ taskId });
    expect(((await state()) as any).chat.find((entry: any) => entry.id === taskId)).toMatchObject({
      role: 'user',
      origin: 'agent',
    });
    expect(await requestStart(ws, startInput, 901)).toMatchObject({
      result: { taskId, status: 'existing' },
    });
    expect(executor.createTask).toHaveBeenCalledTimes(1);
    expect(await requestStart(ws, { ...startInput, prompt: 'changed' }, 902)).toMatchObject({
      code: 'TASK_START_CONFLICT',
    });
    await ask({ type: 'remote-stop' });
    expect(await requestStart(ws, startInput, 903)).toMatchObject({
      result: { taskId, status: 'existing' },
    });
    expect((await state()).loopActive).toBe(false);
  });
  it('compatibility setting defaults off and persists across Stop and new tasks', async () => {
    const ws = await taskStartSetup();
    const first = await requestStart(ws);
    const taskId = (first!.result as any).taskId;
    const hooks = executor.configureControlRecovery.mock.calls.at(-1)![0];
    expect(hooks.automaticRemovalEnabled()).toBe(false);
    expect((await ask({ type: 'remote-compatibility-set-enabled', enabled: true })).ok).toBe(true);
    expect(hooks.automaticRemovalEnabled()).toBe(true);
    await ask({ type: 'remote-compatibility-set-enabled', enabled: false });
    expect(executor.revokeAutomaticRemoval).toHaveBeenCalledTimes(1);
    expect(hooks.automaticRemovalEnabled()).toBe(false);
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    await ask({ type: 'remote-stop' });
    expect(hooks.automaticRemovalEnabled()).toBe(false);
    expect((await state()).compatibilityEnabled).toBe(true);
    executor.currentControl.mockReturnValue(null);
    const second = await requestStart(
      ws,
      { ...startInput, requestId: '33333333-3333-4333-8333-333333333333' },
      901,
    );
    expect(second).toMatchObject({ type: 'resp', result: { status: 'started' } });
    expect(hooks.automaticRemovalEnabled()).toBe(true);
  });
  it('compatibility persists across disconnect but cannot remove without active control', async () => {
    const ws = await taskStartSetup();
    const first = await requestStart(ws);
    const taskId = (first!.result as any).taskId;
    const hooks = executor.configureControlRecovery.mock.calls.at(-1)![0];
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    const control = executor.currentControl();
    executor.currentControl.mockReturnValue(null);
    expect(hooks.automaticRemovalEnabled()).toBe(false);
    executor.currentControl.mockReturnValue(control);
    expect(hooks.automaticRemovalEnabled()).toBe(true);
    ws.serverClose(1006);
    await flush();
    expect(hooks.automaticRemovalEnabled()).toBe(false);
    expect((await state()).compatibilityEnabled).toBe(true);
  });
  it('loads saved compatibility preference after worker restart without granting idle control', async () => {
    (storage.remoteConfig as any).compatibilityEnabled = true;
    await bootConnected();
    expect((await state()).compatibilityEnabled).toBe(true);
    expect(executor.configureControlRecovery.mock.calls.at(-1)![0].automaticRemovalEnabled()).toBe(
      false,
    );
  });
  it('keeps compatibility after successful task completion but disables idle removal', async () => {
    const ws = await taskStartSetup();
    await requestStart(ws);
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    await respond(ws, ws.last('agent-request')!, { kind: 'done', text: 'Finished' });
    expect((await state()).compatibilityEnabled).toBe(true);
    expect(executor.configureControlRecovery.mock.calls.at(-1)![0].automaticRemovalEnabled()).toBe(
      false,
    );
    expect((storage.remoteConfig as any).compatibilityEnabled).toBe(true);
  });
  it.each([
    { relayUrl: 'wss://new.example/ext', key: KEY },
    { relayUrl: 'wss://agent.example/browser-remote/ext', key: 'b'.repeat(64) },
  ])('clears saved compatibility when connection identity changes: %j', async (change) => {
    await bootConnected();
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    expect((await ask({ type: 'remote-save', ...change })).ok).toBe(true);
    expect((storage.remoteConfig as any).compatibilityEnabled).toBe(false);
    expect((await state()).compatibilityEnabled).toBe(false);
  });
  it('failed enable does not grant permission, failed disable still revokes immediately', async () => {
    await bootConnected();
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('disk full'));
    expect((await ask({ type: 'remote-compatibility-set-enabled', enabled: true })).ok).toBe(false);
    expect((await state()).compatibilityEnabled).toBe(false);
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('disk full'));
    expect((await ask({ type: 'remote-compatibility-set-enabled', enabled: false })).ok).toBe(
      false,
    );
    expect((await state()).compatibilityEnabled).toBe(false);
    expect(executor.revokeAutomaticRemoval).toHaveBeenCalled();
  });
  it('saving unchanged connection identity preserves compatibility', async () => {
    await bootConnected();
    await ask({ type: 'remote-compatibility-set-enabled', enabled: true });
    await ask({
      type: 'remote-save',
      relayUrl: 'wss://agent.example/browser-remote/ext',
      key: KEY,
    });
    expect((storage.remoteConfig as any).compatibilityEnabled).toBe(true);
  });
  it.each([false, true])(
    'Stop with an unconfirmed interrupt fully ends the turn (resume=%s) so the next task-start is not a conflict',
    async (resume) => {
      const ws = await taskStartSetup(true, resume);
      const request = await begin(ws, '咋样了');
      const stopped = ask({ type: 'remote-stop' });
      await flush();
      await vi.advanceTimersByTimeAsync(11000);
      expect((await stopped).ok).toBe(true);
      const end = ws.last('agent-turn-end')!;
      expect(end).toMatchObject({ taskId: request.taskId, status: 'stopped', interrupt: true });
      if (resume)
        ws.receive({
          type: 'task-ack',
          runtimeEpoch: end.runtimeEpoch,
          deliveryId: end.deliveryId,
        });
      await flush();
      expect(await state()).toMatchObject({
        loopActive: false,
        chatBusy: false,
        error: 'ui.error.agentStopUnconfirmed',
      });
      executor.currentControl.mockReturnValue(null);
      expect(await requestStart(ws)).toMatchObject({ type: 'resp', result: { status: 'started' } });
    },
  );
  it('releases a new task whose first request gets no Agent progress for 5 minutes', async () => {
    const ws = await taskStartSetup();
    const request = await begin(ws, '咋样了');
    await idle(ws, 5 * 60_000 - 1000);
    expect((await state()).loopActive).toBe(true);
    await idle(ws, 1000);
    await flush();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'interrupted',
    });
    const chat = (await state()).chat as ChatEntry[];
    expect(chat.at(-1)).toMatchObject({
      role: 'assistant',
      notice: { kind: 'agent-not-responding' },
    });
    expect(chat.find((entry) => entry.id === request.taskId)?.loopStatus).toBe('interrupted');
    expect(await state()).toMatchObject({ loopActive: false, chatBusy: false });
    // A late decision is refused by the extension as well; nothing is rendered.
    await respond(ws, request, { kind: 'done', text: 'late reply' });
    expect(((await state()).chat as ChatEntry[]).some((m) => m.text === 'late reply')).toBe(false);
    executor.currentControl.mockReturnValue(null);
    expect(await requestStart(ws)).toMatchObject({ type: 'resp', result: { status: 'started' } });
  });
  it('Agent activity on the first request keeps a slow task alive past 5 minutes', async () => {
    const ws = await taskStartSetup();
    const request = await begin(ws);
    ws.receive({
      type: 'agent-activity',
      endpointId: `abababababab.${storage.remoteBrowserId}`,
      taskId: request.taskId,
      sequence: 1,
      category: 'command',
      detail: 'python3',
    });
    await idle(ws, 8 * 60_000);
    expect((await state()).loopActive).toBe(true);
  });
  it('refuses agent start while a panel task is active', async () => {
    const ws = await taskStartSetup();
    await begin(ws);
    expect(await requestStart(ws)).toMatchObject({ code: 'TASK_START_CONFLICT' });
    expect(executor.createTask).not.toHaveBeenCalled();
  });
  it('defers the first request until the owned task tab finishes navigating', async () => {
    const ws = await taskStartSetup();
    vi.mocked(chrome.tabs.get).mockResolvedValueOnce({
      id: 20,
      windowId: 1,
      status: 'loading',
      pendingUrl: startInput.url,
    } as any);
    ws.receive({ type: 'req', id: 900, method: 'task.start', params: startInput });
    await flush();
    expect(ws.last('agent-request')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(ws.last('agent-request')).toBeDefined();
    expect(executor.createTask).toHaveBeenCalledTimes(1);
  });
  it('Stop while waiting for the first page prevents a late agent request', async () => {
    const ws = await taskStartSetup();
    vi.mocked(chrome.tabs.get as (tabId: number) => Promise<chrome.tabs.Tab>).mockResolvedValue({
      id: 20,
      windowId: 1,
      status: 'loading',
      pendingUrl: startInput.url,
    } as any);
    ws.receive({ type: 'req', id: 900, method: 'task.start', params: startInput });
    await flush();
    await ask({ type: 'remote-stop' });
    await vi.advanceTimersByTimeAsync(100);
    expect(ws.frames.findLast((frame) => frame.id === 900)).toMatchObject({
      code: 'TASK_START_REVOKED',
    });
    expect(ws.last('agent-request')).toBeUndefined();
    expect(await requestStart(ws, startInput, 901)).toMatchObject({ code: 'TASK_START_REVOKED' });
    expect(executor.createTask).toHaveBeenCalledTimes(1);
  });
  it('pause rejects Agent work while staying connected, persists, and resume restores it', async () => {
    const ws = await taskStartSetup();
    expect((await ask({ type: 'remote-set-paused', paused: true })).ok).toBe(true);
    expect(await state()).toMatchObject({ paused: true, connected: true });
    expect(chrome.storage.local.set).toHaveBeenCalledWith({
      remoteConfig: expect.objectContaining({ paused: true }),
    });
    expect(await requestStart(ws)).toMatchObject({ type: 'error', code: 'BROWSER_PAUSED' });
    expect(executor.createTask).not.toHaveBeenCalled();
    expect((await ask({ type: 'remote-set-paused', paused: false })).ok).toBe(true);
    expect((await state()).paused).toBe(false);
    expect(await requestStart(ws, startInput, 902)).not.toMatchObject({ code: 'BROWSER_PAUSED' });
  });
  it.each([
    { type: 'remote-set-enabled', enabled: false },
    { type: 'remote-save', relayUrl: 'wss://other.example/ext', key: 'b'.repeat(64) },
  ])('revokes permission before saving connection changes: $type', async (change) => {
    const ws = await taskStartSetup();
    let finish!: () => void;
    vi.mocked(chrome.storage.local.set).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = ask(change);
    await flush();
    expect((await state()).agentStartEnabled).toBe(false);
    expect(await requestStart(ws)).toMatchObject({ code: 'TASK_START_DISABLED' });
    expect(executor.createTask).not.toHaveBeenCalled();
    finish();
    expect((await saving).ok).toBe(true);
  });
  it.each([
    ['target_closed', 'TASK_START_CONTROL_LOST'],
    ['foreign_frame', 'TASK_START_CONTROL_LOST'],
    ['canceled_by_user', 'TASK_START_REVOKED'],
    ['tab_closed', 'TASK_START_REVOKED'],
    ['other', 'TASK_START_REVOKED'],
  ])(
    'control lost while waiting for the first page (%s) is reported as %s (#53)',
    async (cause, code) => {
      const ws = await taskStartSetup();
      vi.mocked(chrome.tabs.get as (tabId: number) => Promise<chrome.tabs.Tab>).mockResolvedValue({
        id: 20,
        windowId: 1,
        status: 'loading',
        pendingUrl: startInput.url,
      } as any);
      ws.receive({ type: 'req', id: 900, method: 'task.start', params: startInput });
      await flush();
      executor.currentControl.mockReturnValue(null);
      executor.lastControlEndReason.mockReturnValue(cause as any);
      try {
        await vi.advanceTimersByTimeAsync(100);
        expect(ws.frames.findLast((frame) => frame.id === 900)).toMatchObject({
          type: 'error',
          code,
        });
        expect(ws.last('agent-request')).toBeUndefined();
      } finally {
        executor.lastControlEndReason.mockReturnValue('recovery_failed');
      }
    },
  );
  it('revoking permission during task creation prevents a late task start', async () => {
    const ws = await taskStartSetup();
    let finish!: () => void;
    executor.createTask.mockImplementationOnce(
      (input) =>
        new Promise<void>((resolve) => {
          finish = () => {
            executor.currentControl.mockReturnValue({
              sessionId: input.taskId,
              tabId: 20,
              tabIds: [20],
              phase: 'ready',
            });
            resolve();
          };
        }),
    );
    ws.receive({ type: 'req', id: 900, method: 'task.start', params: startInput });
    await flush();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: false });
    finish();
    await flush();
    expect(ws.frames.findLast((frame) => frame.id === 900)).toMatchObject({
      code: 'TASK_START_REVOKED',
    });
    expect(ws.last('agent-request')).toBeUndefined();
    expect(executor.release).toHaveBeenCalled();
    expect((await state()).agentStartEnabled).toBe(false);
  });
  const currentTabInput = {
    requestId: '44444444-4444-4444-8444-444444444444',
    prompt: 'Finish the upload form I already filled in',
    target: 'current-tab',
  };
  const userTab = {
    id: 3,
    windowId: 1,
    active: true,
    status: 'complete',
    url: 'https://example.com/upload',
    title: 'Upload video',
  };
  const currentTabSetup = async (tab: Record<string, unknown> = userTab) => {
    const ws = await taskStartSetup();
    chrome.tabs.query = vi.fn(async () => [tab]) as any;
    chrome.tabs.get = vi.fn(async (id: number) => ({ ...tab, id })) as any;
    chrome.tabs.create = vi.fn() as any;
    chrome.webNavigation = {
      getFrame: vi.fn(async () => ({ documentId: 'user-document', url: tab.url })),
    } as any;
    return ws;
  };
  it('starts on the user current tab without opening a tab or taking control', async () => {
    const ws = await currentTabSetup();
    const first = await requestStart(ws, currentTabInput as any);
    expect(first).toMatchObject({
      type: 'resp',
      result: { requestId: currentTabInput.requestId, status: 'started' },
    });
    expect(executor.createTask).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.windows.getLastFocused).toHaveBeenCalledWith({ windowTypes: ['normal'] });
    const taskId = (first!.result as any).taskId;
    const request = ws.last('agent-request')!;
    expect(request).toMatchObject({ taskId });
    // Same pinned context as a panel message: the Agent borrows it with use-current-tab.
    expect((request.context as any).pages[0]).toMatchObject({
      type: 'current-page',
      contextId: taskId,
      tabId: 3,
      url: userTab.url,
    });
    const entry = ((await state()) as any).chat.find((item: any) => item.id === taskId);
    expect(entry).toMatchObject({
      role: 'user',
      origin: 'agent',
      text: currentTabInput.prompt,
      page: { url: userTab.url, title: userTab.title },
    });
    expect((await state()).loopActive).toBe(true);
    expect(await requestStart(ws, currentTabInput as any, 901)).toMatchObject({
      result: { taskId, status: 'existing' },
    });
    expect(await requestStart(ws, { ...currentTabInput, prompt: 'x' } as any, 902)).toMatchObject({
      code: 'TASK_START_CONFLICT',
    });
    // Stop works as for any agent-started task.
    await ask({ type: 'remote-stop' });
    expect((await state()).loopActive).toBe(false);
  });
  it.each([
    [{ ...userTab, url: 'https://www.paypal.com/myaccount' }, 'TASK_START_SITE_DENIED'],
    [{ ...userTab, url: 'chrome://settings/' }, 'TASK_START_PAGE_RESTRICTED'],
    [{ ...userTab, url: 'https://chromewebstore.google.com/' }, 'TASK_START_PAGE_RESTRICTED'],
    [{ ...userTab, incognito: true }, 'TASK_START_PAGE_RESTRICTED'],
    [{ ...userTab, pendingUrl: 'https://example.com/next' }, 'TASK_START_PAGE_NOT_READY'],
  ])('refuses current tab %j with %s and never falls back to a new tab', async (tab, code) => {
    const ws = await currentTabSetup(tab);
    expect(await requestStart(ws, currentTabInput as any)).toMatchObject({ type: 'error', code });
    expect(executor.createTask).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(ws.last('agent-request')).toBeUndefined();
    expect(await state()).toMatchObject({ loopActive: false, chatBusy: false });
    // The refusal is retained for the request ID; it is not retried as something else.
    expect(await requestStart(ws, currentTabInput as any, 901)).toMatchObject({ code });
    expect(executor.createTask).not.toHaveBeenCalled();
  });
  it('refuses when no normal window is focused or the window is private', async () => {
    const ws = await currentTabSetup();
    vi.mocked(chrome.windows.getLastFocused).mockRejectedValueOnce(new Error('No window'));
    expect(await requestStart(ws, currentTabInput as any)).toMatchObject({
      code: 'TASK_START_NO_TAB',
    });
    vi.mocked(chrome.windows.getLastFocused).mockResolvedValueOnce({
      id: 1,
      incognito: true,
    } as any);
    expect(
      await requestStart(
        ws,
        { ...currentTabInput, requestId: '55555555-5555-4555-8555-555555555555' } as any,
        901,
      ),
    ).toMatchObject({ code: 'TASK_START_PAGE_RESTRICTED' });
    expect(executor.createTask).not.toHaveBeenCalled();
  });
  it.each([
    ['closed', () => null, 'TASK_START_TAB_CLOSED'],
    [
      'navigated away',
      () => ({ ...userTab, url: 'https://example.com/other' }),
      'TASK_START_PAGE_CHANGED',
    ],
    ['moved', () => ({ ...userTab, windowId: 2 }), 'TASK_START_PAGE_CHANGED'],
  ])('refuses a tab %s while the start is checked', async (_name, after, code) => {
    const ws = await currentTabSetup();
    let calls = 0;
    // captureCurrentPage reads the tab first; the start's own re-check sees the change.
    chrome.tabs.get = vi.fn(async (id: number) => {
      calls++;
      if (calls === 1) return { ...userTab, id };
      const tab = after();
      if (!tab) throw new Error('No tab with id');
      return tab;
    }) as any;
    expect(await requestStart(ws, currentTabInput as any)).toMatchObject({ type: 'error', code });
    expect(executor.createTask).not.toHaveBeenCalled();
    expect(ws.last('agent-request')).toBeUndefined();
    expect(await state()).toMatchObject({ loopActive: false, chatBusy: false });
  });
  it('a same-URL reload during the start is refused as a page change', async () => {
    const ws = await currentTabSetup();
    chrome.webNavigation.getFrame = vi.fn(async () => ({
      documentId: 'reloaded',
      url: 'https://example.com/elsewhere',
    })) as any;
    expect(await requestStart(ws, currentTabInput as any)).toMatchObject({
      code: 'TASK_START_PAGE_CHANGED',
    });
  });
  it('current-tab start keeps the session permission and conflict rules', async () => {
    const ws = await currentTabSetup();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: false });
    expect(await requestStart(ws, currentTabInput as any)).toMatchObject({
      code: 'TASK_START_DISABLED',
    });
    await ask({ type: 'remote-agent-start-set-enabled', enabled: true });
    await begin(ws);
    expect(
      await requestStart(
        ws,
        { ...currentTabInput, requestId: '66666666-6666-4666-8666-666666666666' } as any,
        901,
      ),
    ).toMatchObject({ code: 'TASK_START_CONFLICT' });
  });
  it('revoking permission while the current tab is captured prevents a late start', async () => {
    const ws = await currentTabSetup();
    let finish!: () => void;
    chrome.webNavigation.getFrame = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ documentId: 'user-document', url: userTab.url });
        }),
    ) as any;
    ws.receive({ type: 'req', id: 900, method: 'task.start', params: currentTabInput });
    await flush();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: false });
    finish();
    await flush();
    expect(ws.frames.findLast((frame) => frame.id === 900)).toMatchObject({
      code: 'TASK_START_REVOKED',
    });
    expect(ws.last('agent-request')).toBeUndefined();
    expect(executor.createTask).not.toHaveBeenCalled();
  });
  it('URL start still opens its own task tab when current-tab is supported', async () => {
    const ws = await currentTabSetup();
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 20,
        tabIds: [20],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    chrome.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 1,
      status: 'complete',
      url: 'https://example.com/',
    })) as any;
    chrome.webNavigation.getFrame = vi.fn(async () => ({
      documentId: 'task-document',
      url: 'https://example.com/',
    })) as any;
    expect(await requestStart(ws)).toMatchObject({ type: 'resp', result: { status: 'started' } });
    expect(executor.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 3, windowId: 1, url: startInput.url }),
    );
    expect((ws.last('agent-request')!.context as any).pages[0]).toMatchObject({ tabId: 20 });
  });
  // #55: A and C operated by an earlier task of this conversation, B is the user's current tab.
  const CONVERSATION = 'c'.repeat(32);
  const taskTabs: Record<number, Record<string, unknown>> = {
    10: {
      id: 10,
      windowId: 1,
      status: 'complete',
      url: 'https://forms.example/apply',
      title: 'Application form',
    },
    11: {
      id: 11,
      windowId: 1,
      status: 'complete',
      url: 'https://news.example/',
      title: 'News',
      active: true,
    },
    12: {
      id: 12,
      windowId: 1,
      status: 'complete',
      url: 'https://search.example/?q=x',
      title: 'Search results',
    },
  };
  const taskDocuments: Record<number, string> = { 10: 'doc-a', 11: 'doc-b', 12: 'doc-c' };
  const grantOf = (id: number) => ({
    id,
    windowId: 1,
    url: taskTabs[id]!.url,
    title: taskTabs[id]!.title,
  });
  const resumeSetup = async () => {
    const ws = await taskStartSetup();
    chrome.tabs.get = vi.fn(async (id: number) => {
      if (!taskTabs[id]) throw new Error(`No tab with id: ${id}`);
      return { ...taskTabs[id] };
    }) as any;
    chrome.tabs.query = vi.fn(async () => [{ ...taskTabs[11] }]) as any;
    Object.assign(chrome.tabs, {
      create: vi.fn(),
      update: vi.fn(),
      reload: vi.fn(),
      group: vi.fn(),
    });
    chrome.webNavigation.getFrame = vi.fn(async ({ tabId }: { tabId: number }) =>
      taskDocuments[tabId] ? { documentId: taskDocuments[tabId], url: taskTabs[tabId]?.url } : null,
    ) as any;
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 10,
        tabIds: [10],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    // Round 1 opens A by URL and operates A, then C; it ends after a partial fill.
    const first = await requestStart(ws, {
      ...startInput,
      url: 'https://forms.example/apply',
      conversation: CONVERSATION,
    } as any);
    expect(first).toMatchObject({ type: 'resp', result: { status: 'started' } });
    executor.currentGrant.mockReturnValue(grantOf(10) as any);
    await respond(ws, ws.last('agent-request')!, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://forms.example/apply' } }],
    });
    vi.setSystemTime(Date.now() + 1000);
    executor.currentGrant.mockReturnValue(grantOf(12) as any);
    await respond(
      ws,
      ws.last('agent-request')!,
      {
        kind: 'actions',
        actions: [{ method: 'open', params: { url: 'https://search.example/?q=x' } }],
      },
      2,
    );
    await respond(ws, ws.last('agent-request')!, { kind: 'done', text: 'Filled part of it' }, 3);
    await flush();
    expect((await state()).loopActive).toBe(false);
    executor.currentControl.mockReturnValue(null);
    executor.currentGrant.mockReturnValue(null);
    vi.mocked(chrome.tabs.query).mockClear();
    executor.createTask.mockClear();
    return ws;
  };
  const listPages = async (ws: Socket, id = 950) => {
    ws.receive({ type: 'req', id, method: 'task.pages', params: { conversation: CONVERSATION } });
    await flush();
    return ws.frames.findLast((frame) => frame.id === id) as any;
  };
  const resumeInput = (extra: Record<string, unknown> = {}, n = 1) => ({
    requestId: `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`,
    prompt: 'Fill in the remaining two fields',
    target: 'task-page',
    conversation: CONVERSATION,
    ...extra,
  });
  const expectUntouched = () => {
    expect(executor.createTask).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.reload).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    // The user's current tab B is never looked up as a target.
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(vi.mocked(chrome.tabs.get).mock.calls.some(([id]) => id === 11)).toBe(false);
  };
  it('lists the conversation task pages, last operated first, with their state', async () => {
    const ws = await resumeSetup();
    const listed = await listPages(ws);
    expect(listed).toMatchObject({ type: 'resp' });
    expect(listed.result.pages).toEqual([
      expect.objectContaining({
        url: 'https://search.example/?q=x',
        title: 'Search results',
        state: 'available',
      }),
      expect.objectContaining({
        url: 'https://forms.example/apply',
        title: 'Application form',
        state: 'available',
      }),
    ]);
    expect(Object.keys(listed.result.pages[0]).sort()).toEqual([
      'operatedAt',
      'pageRef',
      'state',
      'title',
      'url',
    ]);
    // Another conversation sees nothing.
    ws.receive({
      type: 'req',
      id: 951,
      method: 'task.pages',
      params: { conversation: 'd'.repeat(32) },
    });
    await flush();
    expect(ws.frames.findLast((frame) => frame.id === 951)).toMatchObject({
      result: { pages: [] },
    });
  });
  it('"continue" resumes the last operated page C while the user is on B', async () => {
    const ws = await resumeSetup();
    const started = await requestStart(ws, resumeInput() as any, 960);
    expect(started).toMatchObject({ type: 'resp', result: { status: 'started' } });
    const request = ws.last('agent-request')!;
    expect(request.taskId).toBe((started!.result as any).taskId);
    // Pinned like a current-tab start: the Agent takes control with use-current-tab.
    expect((request.context as any).pages[0]).toMatchObject({
      type: 'current-page',
      contextId: (started!.result as any).taskId,
      tabId: 12,
      url: 'https://search.example/?q=x',
    });
    expectUntouched();
  });
  it('a named page resumes A by its pageRef while the user is on B', async () => {
    const ws = await resumeSetup();
    const pages = (await listPages(ws)).result.pages;
    const form = pages.find((page: any) => page.title === 'Application form');
    const started = await requestStart(ws, resumeInput({ pageRef: form.pageRef }) as any, 961);
    expect(started).toMatchObject({ type: 'resp', result: { status: 'started' } });
    expect((ws.last('agent-request')!.context as any).pages[0]).toMatchObject({
      tabId: 10,
      url: 'https://forms.example/apply',
    });
    expectUntouched();
  });
  it.each([
    ['closed', () => delete taskTabs[12], 'TASK_START_TAB_CLOSED', 'closed'],
    [
      'reloaded or navigated',
      () => (taskDocuments[12] = 'doc-c2'),
      'TASK_START_PAGE_CHANGED',
      'changed',
    ],
  ])(
    'refuses a resumed page that was %s and never falls back',
    async (_name, change, code, pageState) => {
      const savedTab = taskTabs[12];
      const savedDocument = taskDocuments[12];
      try {
        const ws = await resumeSetup();
        change();
        expect((await listPages(ws)).result.pages[0]).toMatchObject({ state: pageState });
        expect(await requestStart(ws, resumeInput() as any, 962)).toMatchObject({
          type: 'error',
          code,
        });
        expect(ws.frames.filter((frame) => frame.type === 'agent-request')).toHaveLength(3);
        expect(await state()).toMatchObject({ loopActive: false, chatBusy: false });
        expectUntouched();
      } finally {
        taskTabs[12] = savedTab!;
        taskDocuments[12] = savedDocument!;
      }
    },
  );
  it('refuses an unknown pageRef or a conversation without task pages', async () => {
    const ws = await resumeSetup();
    expect(
      await requestStart(
        ws,
        resumeInput({ pageRef: '99999999-9999-4999-8999-999999999999' }) as any,
        963,
      ),
    ).toMatchObject({ code: 'TASK_START_NO_TASK_PAGE' });
    expect(
      await requestStart(ws, resumeInput({ conversation: 'd'.repeat(32) }, 2) as any, 964),
    ).toMatchObject({ code: 'TASK_START_NO_TASK_PAGE' });
    expectUntouched();
  });
  it('starts without a conversation record nothing; revoking permission clears the record', async () => {
    const ws = await resumeSetup();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: false });
    expect(await listPages(ws)).toMatchObject({ type: 'error', code: 'TASK_START_DISABLED' });
    expect(await requestStart(ws, resumeInput() as any, 965)).toMatchObject({
      code: 'TASK_START_DISABLED',
    });
    await ask({ type: 'remote-agent-start-set-enabled', enabled: true });
    await flush();
    expect((await listPages(ws, 966)).result.pages).toEqual([]);
    // A start that names no conversation operates pages without recording them.
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 10,
        tabIds: [10],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    await requestStart(
      ws,
      { ...startInput, requestId: '88888888-8888-4888-8888-888888888888' },
      967,
    );
    executor.currentGrant.mockReturnValue(grantOf(10) as any);
    await respond(ws, ws.last('agent-request')!, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://forms.example/apply' } }],
    });
    await respond(ws, ws.last('agent-request')!, { kind: 'done', text: 'Done' }, 2);
    await flush();
    expect((await listPages(ws, 968)).result.pages).toEqual([]);
  });
  const DAY = 86_400_000;
  const BINDING = 'wss://agent.example/browser-remote/ext|abababababab';
  const grantRecord = () => storage.agentStartGrant as Record<string, unknown> | undefined;
  it('persists agent-start permission for seven days by default', async () => {
    await taskStartSetup();
    const now = Date.now();
    expect(grantRecord()).toEqual({ binding: BINDING, grantedAt: now, expiresAt: now + 7 * DAY });
    expect(JSON.stringify(grantRecord())).not.toContain(KEY);
    expect(await state()).toMatchObject({
      agentStartEnabled: true,
      agentStartExpiresAt: now + 7 * DAY,
    });
  });
  it('persists a permanent agent-start grant without scheduling expiry', async () => {
    await bootConnected(false, false, true, false, false, false, true);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const result = await ask({
      type: 'remote-agent-start-set-enabled',
      enabled: true,
      durationMinutes: null,
    });
    expect(result.ok).toBe(true);
    expect(grantRecord()).toMatchObject({ binding: BINDING, expiresAt: null });
    expect(result.value).toMatchObject({ agentStartEnabled: true, agentStartExpiresAt: null });
    expect(timers.mock.calls.some(([, delay]) => delay === 2_147_483_647)).toBe(false);
  });
  it('restores an unexpired grant bound to this connection after a worker restart', async () => {
    const now = Date.now();
    storage.agentStartGrant = { binding: BINDING, grantedAt: now - DAY, expiresAt: now + DAY };
    const ws = await bootConnected(false, false, true, false, false, false, true);
    expect(await state()).toMatchObject({
      agentStartEnabled: true,
      agentStartExpiresAt: now + DAY,
    });
    chrome.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 1,
      status: 'complete',
      url: 'https://example.com/',
    })) as any;
    chrome.windows.get = vi.fn(async () => ({ id: 1 })) as any;
    chrome.webNavigation = {
      getFrame: vi.fn(async () => ({ documentId: 'task-document', url: 'https://example.com/' })),
    } as any;
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 20,
        tabIds: [20],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    expect(await requestStart(ws)).toMatchObject({ type: 'resp' });
  });
  it.each([
    [
      'expired',
      () => ({ binding: BINDING, grantedAt: Date.now() - 2 * DAY, expiresAt: Date.now() }),
    ],
    [
      'bound to another key',
      () => ({
        binding: 'wss://agent.example/browser-remote/ext|cdcdcdcdcdcd',
        grantedAt: Date.now(),
        expiresAt: null,
      }),
    ],
    [
      'bound to another relay',
      () => ({
        binding: 'wss://other.example/ext|abababababab',
        grantedAt: Date.now(),
        expiresAt: null,
      }),
    ],
    [
      'created after the current clock',
      () => ({ binding: BINDING, grantedAt: Date.now() + DAY, expiresAt: Date.now() + 2 * DAY }),
    ],
    [
      'longer than thirty days',
      () => ({ binding: BINDING, grantedAt: Date.now(), expiresAt: Date.now() + 31 * DAY }),
    ],
    ['damaged', () => ({ binding: BINDING, grantedAt: 'yesterday', expiresAt: null })],
  ])('does not restore and removes a grant that is %s', async (_name, record) => {
    storage.agentStartGrant = record();
    const ws = await bootConnected(false, false, true, false, false, false, true);
    expect((await state()).agentStartEnabled).toBe(false);
    expect('agentStartGrant' in storage).toBe(false);
    expect(await requestStart(ws)).toMatchObject({ code: 'TASK_START_DISABLED' });
  });
  it('forgets task pages recorded under a grant that expired while the worker slept', async () => {
    let session: Record<string, unknown> = {
      recentTaskPages: {
        [`${BINDING}\n${CONVERSATION}`]: [
          {
            pageRef: '33333333-3333-4333-8333-000000000001',
            tabId: 10,
            windowId: 1,
            documentId: 'doc-a',
            url: 'https://forms.example/apply',
            title: 'Application form',
            operatedAt: Date.now() - DAY,
          },
        ],
      },
    };
    chrome.storage.session.get = vi.fn(async (key: string) =>
      key in session ? { [key]: session[key] } : {},
    ) as any;
    chrome.storage.session.set = vi.fn(async (items: Record<string, unknown>) => {
      session = { ...session, ...JSON.parse(JSON.stringify(items)) };
    }) as any;
    storage.agentStartGrant = {
      binding: BINDING,
      grantedAt: Date.now() - 8 * DAY,
      expiresAt: Date.now() - DAY,
    };
    const ws = await bootConnected(false, false, true, false, false, false, true);
    expect((await state()).agentStartEnabled).toBe(false);
    chrome.tabs.get = vi.fn(async (id: number) => {
      if (!taskTabs[id]) throw new Error(`No tab with id: ${id}`);
      return { ...taskTabs[id] };
    }) as any;
    chrome.webNavigation = {
      getFrame: vi.fn(async ({ tabId }: { tabId: number }) =>
        taskDocuments[tabId]
          ? { documentId: taskDocuments[tabId], url: taskTabs[tabId]?.url }
          : null,
      ),
    } as any;
    expect((await ask({ type: 'remote-agent-start-set-enabled', enabled: true })).ok).toBe(true);
    expect((await listPages(ws)).result.pages).toEqual([]);
    expect(session.recentTaskPages).toEqual({});
  });
  it('does not restore a grant while the connection is switched off', async () => {
    storage.remoteConfig = { ...(storage.remoteConfig as object), enabled: false };
    storage.agentStartGrant = { binding: BINDING, grantedAt: Date.now(), expiresAt: null };
    startRemoteBackground();
    await flush();
    expect((await state()).agentStartEnabled).toBe(false);
    expect('agentStartGrant' in storage).toBe(false);
  });
  it('expiry revokes like turning the permission off and stops the Agent task', async () => {
    const ws = await bootConnected(false, false, true, false, false, false, true);
    chrome.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 1,
      status: 'complete',
      url: 'https://example.com/',
    })) as any;
    chrome.windows.get = vi.fn(async () => ({ id: 1 })) as any;
    chrome.webNavigation = {
      getFrame: vi.fn(async () => ({ documentId: 'task-document', url: 'https://example.com/' })),
    } as any;
    executor.createTask.mockImplementation(async (input) => {
      executor.currentControl.mockReturnValue({
        sessionId: input.taskId,
        tabId: 20,
        tabIds: [20],
        phase: 'ready',
        windowId: 1,
      } as any);
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const start = Date.now();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: true, durationMinutes: 1440 });
    const expiry = timers.mock.calls.find(([, delay]) => delay === DAY)!;
    expect(expiry).toBeDefined();
    expect(await requestStart(ws)).toMatchObject({ type: 'resp' });
    expect((await state()).loopActive).toBe(true);
    vi.setSystemTime(start + DAY);
    (expiry[0] as () => void)();
    await vi.advanceTimersByTimeAsync(100);
    expect(await state()).toMatchObject({ agentStartEnabled: false, loopActive: false });
    expect(await state()).not.toHaveProperty('agentStartExpiresAt', expect.anything());
    expect('agentStartGrant' in storage).toBe(false);
    expect(broadcasts.at(-1)).toMatchObject({ state: { agentStartEnabled: false } });
  });
  it('re-arms a thirty-day agent-start grant without revoking early', async () => {
    await bootConnected(false, false, true, false, false, false, true);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const start = Date.now();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: true, durationMinutes: 43200 });
    const early = timers.mock.calls.find(([, delay]) => delay === 2_147_483_647)!;
    expect(early).toBeDefined();
    vi.setSystemTime(start + 2_147_483_647);
    (early[0] as () => void)();
    await flush();
    expect((await state()).agentStartEnabled).toBe(true);
    expect(grantRecord()).toBeDefined();
    const remainder = 30 * DAY - 2_147_483_647;
    const final = timers.mock.calls.find(([, delay]) => delay === remainder)!;
    expect(final).toBeDefined();
    vi.setSystemTime(start + 30 * DAY);
    (final[0] as () => void)();
    await flush();
    expect((await state()).agentStartEnabled).toBe(false);
    expect('agentStartGrant' in storage).toBe(false);
  });
  it('treats a clock moved before the grant as revoked', async () => {
    const ws = await taskStartSetup();
    vi.setSystemTime(Date.now() - DAY);
    expect(await requestStart(ws)).toMatchObject({ code: 'TASK_START_DISABLED' });
    await flush();
    expect((await state()).agentStartEnabled).toBe(false);
    expect('agentStartGrant' in storage).toBe(false);
    expect(executor.createTask).not.toHaveBeenCalled();
  });
  it('turning the permission off clears the persisted grant', async () => {
    await taskStartSetup();
    expect(grantRecord()).toBeDefined();
    await ask({ type: 'remote-agent-start-set-enabled', enabled: false });
    expect('agentStartGrant' in storage).toBe(false);
    expect((await state()).agentStartExpiresAt).toBeUndefined();
  });
  it.each([
    { type: 'remote-set-enabled', enabled: false },
    { type: 'remote-save', relayUrl: 'wss://other.example/ext', key: 'b'.repeat(64) },
    {
      type: 'remote-save',
      relayUrl: 'wss://agent.example/browser-remote/ext',
      key: 'b'.repeat(64),
    },
  ])('connection changes clear the persisted grant: $type', async (change) => {
    await taskStartSetup();
    expect(grantRecord()).toBeDefined();
    expect((await ask(change)).ok).toBe(true);
    expect('agentStartGrant' in storage).toBe(false);
    expect((await state()).agentStartEnabled).toBe(false);
  });
  it('saving the same connection keeps the grant', async () => {
    await taskStartSetup();
    const saved = grantRecord();
    expect(
      (
        await ask({
          type: 'remote-save',
          relayUrl: 'wss://agent.example/browser-remote/ext',
          key: KEY,
        })
      ).ok,
    ).toBe(true);
    expect(grantRecord()).toEqual(saved);
    expect((await state()).agentStartEnabled).toBe(true);
  });
  it('Stop ends the current Agent task without revoking the grant', async () => {
    const ws = await taskStartSetup();
    expect(await requestStart(ws)).toMatchObject({ type: 'resp' });
    expect((await state()).loopActive).toBe(true);
    await ask({ type: 'remote-stop' });
    expect(await state()).toMatchObject({ loopActive: false, agentStartEnabled: true });
    expect(grantRecord()).toBeDefined();
  });
  it('Stop during half-open transport prevents a new task after reconnect', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.close = vi.fn();
    await vi.advanceTimersByTimeAsync(60000);
    expect((await state()).connected).toBe(false);
    await ask({ type: 'remote-stop' });
    expect((await state()).loopActive).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await state()).loopActive).toBe(false);
  });
  it('explicit Stop preserves possible selected-removal effects', async () => {
    const ws = await bootConnected(false, false, true, false, true, true);
    const request = await begin(ws);
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    expect(hooks.frameSelectionEnabled()).toBe(true);
    const recoveryId = '22222222-2222-4222-8222-222222222222';
    hooks.onSuspended({
      recoveryId,
      expiresAt: Date.now() + 120000,
      reason: 'target_closed',
      cause: 'unknown',
      frameSelection: true,
    });
    await flush();
    let finish!: (value: any) => void;
    executor.execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await respond(ws, ws.last('agent-request')!, {
      kind: 'actions',
      actions: [
        {
          method: 'recover-control',
          params: { recoveryId, selectedCandidateIds: ['33333333-3333-4333-8333-333333333333'] },
        },
      ],
    });
    await ask({ type: 'remote-stop' });
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'stopped',
      reason: 'user_stop',
      interruption: { recoveryRemoval: { requested: 1, outcome: 'unknown' } },
      text: expect.any(String),
    });
    finish({ recovered: true });
    await flush();
    expect(ws.frames.filter((frame) => frame.type === 'agent-turn-end')).toHaveLength(1);
  });
  it('allows control recovery only for an active task with negotiated support', async () => {
    const ws = await bootConnected(false, false, true, false, true);
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    expect(hooks.enabled()).toBe(false);
    await begin(ws);
    expect(hooks.enabled()).toBe(true);
    ws.serverClose(4001);
    expect(hooks.enabled()).toBe(false);
  });

  it('keeps legacy connections ineligible for control recovery', async () => {
    const ws = await bootConnected();
    await begin(ws);
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    expect(hooks.enabled()).toBe(false);
  });

  it('preserves the recovery terminal receipt when executor revokes its retained scope', async () => {
    const ws = await bootConnected(false, false, true, false, true);
    const request = await begin(ws);
    const notify = executor.onState.mock.calls[0]![0] as () => void;
    executor.currentControl.mockReturnValue({
      sessionId: 'test',
      tabId: 3,
      tabIds: [3],
      phase: 'ready',
    });
    notify();
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    hooks.onSuspended({
      recoveryId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Date.now() + 120000,
      reason: 'target_closed',
      cause: 'unknown',
    });
    executor.currentControl.mockReturnValue(null);
    notify();
    hooks.onRevoked('revoked');
    await flush();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'interrupted',
      // The control-end cause is top-level; the strict relay receipt stays unchanged.
      reason: 'recovery_failed',
      interruption: {
        reason: 'CONTROL_LOST',
        resume: 'new-user-message-required',
        recoveryOutcome: 'revoked',
      },
    });
    expect(ws.frames.filter((frame) => frame.type === 'agent-turn-end')).toHaveLength(1);
  });

  it('derives recovery_expired from the receipt outcome, not a stale executor cause', async () => {
    const ws = await bootConnected(false, false, true, false, true);
    const request = await begin(ws);
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    hooks.onSuspended({
      recoveryId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Date.now() + 120000,
      reason: 'target_closed',
      cause: 'unknown',
    });
    executor.lastControlEndReason.mockReturnValue('recovery_failed');
    hooks.onRevoked('expired');
    await flush();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'interrupted',
      reason: 'recovery_expired',
      interruption: { recoveryOutcome: 'expired' },
    });
  });
  it.each(['tab_closed', 'foreign_frame'] as const)(
    'keeps the concrete cause %s even when a recovery receipt is attached',
    async (cause) => {
      const ws = await bootConnected(false, false, true, false, true);
      await begin(ws);
      const hooks = executor.configureControlRecovery.mock.calls[0]![0];
      hooks.onSuspended({
        recoveryId: '22222222-2222-4222-8222-222222222222',
        expiresAt: Date.now() + 120000,
        reason: 'target_closed',
        cause: 'unknown',
      });
      executor.lastControlEndReason.mockReturnValue(cause);
      hooks.onRevoked('revoked');
      await flush();
      expect(ws.last('agent-turn-end')).toMatchObject({ status: 'interrupted', reason: cause });
    },
  );
  it('control lost while awaiting a decision (cancelLoop path) still reports the cause (#33)', async () => {
    const ws = await bootConnected(false, false, true, false, true);
    const notify = executor.onState.mock.calls[0]![0] as () => void;
    executor.currentControl.mockReturnValue({
      sessionId: 'test',
      tabId: 3,
      tabIds: [3],
      phase: 'ready',
    });
    notify();
    const request = await selectPage(ws);
    executor.currentControl.mockReturnValue(null);
    executor.lastControlEndReason.mockReturnValue('target_closed');
    notify();
    await flush();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'interrupted',
      reason: 'target_closed',
    });
  });
  it('returns a terminal recovery receipt even when native cleanup remains pending', async () => {
    const ws = await bootConnected(false, false, true, false, true);
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    const original = await begin(ws);
    const hooks = executor.configureControlRecovery.mock.calls[0]![0];
    hooks.onSuspended({
      recoveryId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Date.now() + 120000,
      reason: 'target_closed',
      cause: 'unknown',
    });
    await flush();
    expect((ws.last('agent-request')!.execution as any).mode).toBe('recovery');
    let finishCleanup!: () => void;
    executor.completeTask.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve;
        }),
    );
    const pingTimer = setInterval(() => ws.receive({ type: 'ping', ts: Date.now() }), 17000);
    await vi.advanceTimersByTimeAsync(121001);
    clearInterval(pingTimer);
    expect(executor.abortControlRecovery).toHaveBeenCalled();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: original.taskId,
      status: 'interrupted',
      interruption: { recoveryOutcome: 'expired' },
    });
    expect((await state()).loopActive).toBe(false);
    ws.receive({ type: 'req', id: 891, method: 'diagnostics.get', params: {} });
    await flush();
    expect(ws.last('resp')).toMatchObject({
      id: 891,
      result: {
        events: expect.arrayContaining([
          expect.objectContaining({
            event: 'runtime-error',
            reason: 'finalize',
            code: 'COMMAND_EXPIRED',
          }),
        ]),
      },
    });
    finishCleanup();
    await flush();
    expect(ws.frames.filter((frame) => frame.type === 'agent-turn-end')).toHaveLength(1);
  });
  it('redacts owner-allowed passwords and codes from detailed logs and action errors (#68)', async () => {
    const { rememberPasswordSecret, rememberOtpSecret, clearPasswordSecrets, clearOtpSecrets } =
      await import('../../utils/otp-secrets');
    rememberPasswordSecret('PW-SECRET-68');
    rememberOtpSecret('428913');
    try {
      const ws = await bootConnected();
      await ask({ type: 'remote-detailed-set-enabled', enabled: true });
      const token = ((await state()).detailedDiagnostics as { consent: string }).consent;
      await ask({
        type: 'remote-detailed-event',
        consent: token,
        event: {
          kind: 'console',
          level: 'error',
          at: Date.now(),
          text: 'typed PW-SECRET-68 and 428913',
          truncated: false,
        },
      });
      const first = JSON.stringify(
        (await ask({ type: 'remote-detailed-preview', consent: token })).value,
      );
      expect(first).toContain('typed');
      expect(first).not.toContain('PW-SECRET-68');
      expect(first).not.toContain('428913');
      const request = await selectPage(ws);
      executor.execute.mockImplementationOnce(async () => {
        throw Object.assign(new Error('page said PW-SECRET-68 / 428913'), {
          code: 'ELEMENT_ERROR',
        });
      });
      await respond(ws, request, {
        kind: 'actions',
        actions: [{ method: 'click', params: { ref: 'e1' } }],
      });
      await flush();
      const later = (await state()).detailedDiagnostics as any;
      const reply = await ask({
        type: 'remote-detailed-preview',
        consent: later.exportConsent ?? later.consent,
      });
      const preview = JSON.stringify(reply.value ?? reply);
      expect(preview).toContain('page said');
      expect(preview).not.toContain('PW-SECRET-68');
      expect(preview).not.toContain('428913');
    } finally {
      clearPasswordSecrets();
      clearOtpSecrets();
    }
  });

  it('detailed logs stay local, require separate consent and purge on recipient changes', async () => {
    const ws = await bootConnected();
    expect((await state()).detailedDiagnostics).toMatchObject({ enabled: false });
    await ask({ type: 'remote-detailed-set-enabled', enabled: true });
    const details = (await state()).detailedDiagnostics as { consent: string };
    const token = details.consent;
    const event = {
      kind: 'console',
      level: 'error',
      at: Date.now(),
      text: 'LOCAL_PRIVATE_STACK',
      truncated: false,
    };
    expect((await ask({ type: 'remote-detailed-event', consent: token, event })).value).toEqual({
      accepted: true,
    });
    expect(
      JSON.stringify((await ask({ type: 'remote-detailed-preview', consent: token })).value),
    ).toContain('LOCAL_PRIVATE_STACK');
    expect(JSON.stringify(await state())).not.toContain('LOCAL_PRIVATE_STACK');
    ws.receive({
      type: 'req',
      id: 989,
      method: 'remote-detailed-preview',
      params: { consent: token },
    });
    await flush();
    expect(ws.last('error')!.code).toBe('UNKNOWN_METHOD');
    expect(JSON.stringify(ws.frames)).not.toContain('LOCAL_PRIVATE_STACK');
    await ask({ type: 'remote-save', relayUrl: 'wss://new.example/ext', key: 'b'.repeat(64) });
    expect((await state()).detailedDiagnostics).toMatchObject({ enabled: false, count: 0 });
    expect((await ask({ type: 'remote-detailed-event', consent: token, event })).value).toEqual({
      accepted: false,
    });
    expect((await ask({ type: 'remote-detailed-preview', consent: token })).ok).toBe(false);
  });
  async function reconnect(status = 'resumed', epoch?: string) {
    await vi.advanceTimersByTimeAsync(1600);
    const ws = sockets.at(-1)!;
    ws.open();
    ws.receive({
      type: 'ready',
      capabilities: [
        'agent-loop-v1',
        'browser-instance-v1',
        'agent-message-v2',
        'agent-input-v1',
        'task-resume-v1',
      ],
      endpointId: `abababababab.${storage.remoteBrowserId}`,
      runtimeEpoch: epoch ?? ws.last('hello')!.runtimeEpoch,
      recoveryWindowMs: 120000,
      resume: { status },
    });
    await flush();
    return ws;
  }
  function ack(ws: Socket, frame: Record<string, unknown>) {
    ws.receive({
      type: 'task-ack',
      deliveryId: frame.deliveryId,
      runtimeEpoch: frame.runtimeEpoch,
    });
  }
  it('retains pending request identity until acknowledgement and resumes the same runtime', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ws.serverClose(1006);
    expect((await state()).loopActive).toBe(true);
    expect((await state()).recovery).toBe('disconnected');
    expect((await state()).error).toBe('');
    expect(executor.completeTask).not.toHaveBeenCalled();
    const next = await reconnect();
    expect(next.last('hello')!.runtimeEpoch).toBe(ws.last('hello')!.runtimeEpoch);
    expect(next.last('hello')!.resume).toEqual({
      taskId: request.taskId,
      requestId: request.id,
      round: 1,
      phase: 'waiting',
    });
    expect(next.last('agent-request')).toEqual(request);
    expect((await state()).recovery).toBe('restored');
    ack(next, request);
    next.serverClose(1006);
    const third = await reconnect();
    expect(third.last('agent-request')).toBeUndefined();
    await respond(third, request, { kind: 'done', text: 'Answer' });
    expect((await state()).loopActive).toBe(false);
  });
  it('expires restored status after three seconds even without a mounted panel', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(1006);
    await reconnect();
    await vi.advanceTimersByTimeAsync(2999);
    expect((await state()).recovery).toBe('restored');
    await vi.advanceTimersByTimeAsync(1);
    expect((await state()).recovery).toBeUndefined();
    expect((await state()).connected).toBe(true);
  });
  it('an old restored timer cannot clear a newer disconnect or failure', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(1006);
    const next = await reconnect();
    await vi.advanceTimersByTimeAsync(2000);
    next.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(['disconnected', 'reconnecting']).toContain((await state()).recovery);
    await vi.advanceTimersByTimeAsync(120000);
    expect((await state()).recovery).toBe('failed');
  });
  it('each recovery gets its own full notice window', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(1006);
    const next = await reconnect();
    await vi.advanceTimersByTimeAsync(500);
    next.serverClose(1006);
    await reconnect();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await state()).recovery).toBe('restored');
    await vi.advanceTimersByTimeAsync(2000);
    expect((await state()).recovery).toBeUndefined();
  });
  it('starting a new task clears the restored notice and its timer', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ack(ws, request);
    ws.serverClose(1006);
    const next = await reconnect();
    await respond(next, request, { kind: 'done', text: 'Finished' });
    ack(next, next.last('agent-turn-end')!);
    await begin(next, 'New task');
    expect((await state()).recovery).toBeUndefined();
    next.serverClose(1006);
    await vi.advanceTimersByTimeAsync(3000);
    expect(['disconnected', 'reconnecting']).toContain((await state()).recovery);
  });
  async function refusedField(
    frameUrl?: string,
    before?: () => Promise<void>,
    targetField = true,
    confirm?: unknown,
  ) {
    const ws = await bootConnected();
    await before?.();
    const request = await selectPage(ws);
    const tab = { id: 7, windowId: 1, url: 'https://example.com/login' } as chrome.tabs.Tab;
    executor.currentGrant.mockReturnValue({ ...tab, title: 'Login' } as any);
    executor.currentControl.mockReturnValue({
      sessionId: 's',
      tabId: 7,
      tabIds: [7],
      windowId: 1,
      phase: 'ready',
    });
    executor.controlLossRevision.mockReturnValue(0);
    executor.sensitiveTargetState.mockResolvedValue('present');
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([tab]);
    vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({
      documentId: 'doc-1',
      url: tab.url,
    } as any);
    executor.execute.mockImplementationOnce(async () => {
      const error = Object.assign(new Error('Password fields are handled by the user'), {
        code: 'SENSITIVE_INPUT',
      });
      if (frameUrl) Object.defineProperty(error, 'frameUrl', { value: frameUrl });
      Object.defineProperty(error, 'targetField', { value: targetField });
      if (confirm) Object.defineProperty(error, 'confirm', { value: confirm });
      throw error;
    });
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'fill', params: { ref: 'e1', text: 'secret' } }],
    });
    await flush();
    return ws;
  }

  it('the native popup gives one answer per refusal and the waiting task receives it', async () => {
    const executeScript = vi.fn(async (_: unknown) => [{ result: true }]);
    const confirm = {
      target: {
        tabId: 7,
        pageUrl: 'https://example.com/login',
        frameUrl: 'https://example.com/login',
        backendNodeId: 5,
        kind: 'password',
      },
      label: 'Password',
    };
    const ws = await refusedField(
      undefined,
      async () => {
        (chrome as any).scripting = { executeScript };
      },
      true,
      confirm,
    );
    expect(executeScript).not.toHaveBeenCalled();
    expect(chrome.action.openPopup).toHaveBeenCalledWith({ windowId: 1 });
    const { sensitiveAuth } = await import('../../utils/sensitive-auth');
    const spec = (await import('../../utils/sensitive-bar')).barSpec(
      sensitiveAuth.pendingRequests()[0]!,
      'en',
    );
    expect(spec.text.question).toContain('example.com');
    // The round is still waiting for the owner: no result was sent yet.
    const before = ws.frames.filter((f) => f.type === 'agent-request').length;
    const bar = messageHandlers.find((h) => h !== internal)!;
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') };
    // A message with the wrong nonce, another tab or another frame decides
    // nothing, and a "site" answer grants nothing before it is verified.
    for (const [nonce, from] of [
      ['x', sender],
      [spec.nonce, { ...sender, tab: { id: 8 } }],
      [spec.nonce, { ...sender, url: chrome.runtime.getURL('sidepanel.html') }],
    ] as const)
      bar(
        { type: 'zylos-sensitive-auth-decision', tabId: 7, id: spec.id, nonce, decision: 'site' },
        from,
        () => {},
      );
    await flush();
    expect(((await state()).siteAccess as any).credentials).toHaveLength(0);
    bar(
      {
        type: 'zylos-sensitive-auth-decision',
        tabId: 7,
        id: spec.id,
        nonce: 'x',
        decision: 'once',
      },
      sender,
      () => {},
    );
    bar(
      {
        type: 'zylos-sensitive-auth-decision',
        tabId: 7,
        id: spec.id,
        nonce: spec.nonce,
        decision: 'once',
      },
      { ...sender, tab: { id: 7 } },
      () => {},
    );
    await flush();
    expect(ws.frames.filter((f) => f.type === 'agent-request').length).toBe(before);
    bar(
      {
        type: 'zylos-sensitive-auth-decision',
        tabId: 7,
        id: spec.id,
        nonce: spec.nonce,
        decision: 'once',
      },
      sender,
      () => {},
    );
    await flush();
    await flush();
    const answered = ws.last('agent-request')! as any;
    const owner = (answered.execution.results as any[]).filter(
      (r) => r.method === 'owner-permission',
    );
    expect(owner).toMatchObject([{ permission: 'inline-confirm', status: 'allowed-once' }]);
    expect(JSON.stringify(answered.execution.results)).not.toContain('credential-entry');
  });

  async function cardRefusal(frameUrl = 'https://example.com/login') {
    const executeScript = vi.fn(async (_: unknown) => [{ result: true }]);
    const target = {
      tabId: 7,
      pageUrl: 'https://example.com/login',
      frameUrl,
      backendNodeId: 5,
      kind: 'password' as const,
    };
    const ws = await refusedField(
      frameUrl === target.pageUrl ? undefined : frameUrl,
      async () => {
        (chrome as any).scripting = { executeScript };
      },
      true,
      { target, label: 'Password' },
    );
    const { sensitiveAuth } = await import('../../utils/sensitive-auth');
    const spec = (await import('../../utils/sensitive-bar')).barSpec(
      sensitiveAuth.pendingRequests()[0]!,
      'en',
    );
    const bar = messageHandlers.find((h) => h !== internal)!;
    const answer = (decision: string, extra: Record<string, unknown> = {}) =>
      bar(
        {
          type: 'zylos-sensitive-auth-decision',
          tabId: 7,
          id: spec.id,
          nonce: spec.nonce,
          decision,
          ...extra,
        },
        { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') },
        () => {},
      );
    const notes = () =>
      ((ws.last('agent-request') as any).execution.results as any[]).filter(
        (r) => r.method === 'owner-permission',
      );
    return { ws, executeScript, target, answer, sensitiveAuth, notes, spec };
  }

  it.each([60, 1440, 10080, 43200, null])(
    'the native site answer persists the selected duration %s on the exact origin',
    async (durationMinutes) => {
      const card = await cardRefusal();
      const before = Date.now();
      card.answer('site', { durationMinutes });
      await flush();
      await flush();
      const credentials = ((await state()).siteAccess as any).credentials;
      expect(credentials).toHaveLength(1);
      expect(credentials[0].origin).toBe('https://example.com');
      if (durationMinutes === null) expect(credentials[0].expiresAt).toBeNull();
      else {
        expect(credentials[0].expiresAt).toBeGreaterThanOrEqual(before + durationMinutes * 60000);
        expect(credentials[0].expiresAt).toBeLessThanOrEqual(Date.now() + durationMinutes * 60000);
      }
      expect(card.notes()).toMatchObject([{ status: 'allowed-site' }]);
    },
  );

  it.each([0, 5, 61, 1440.5, 43201, '1440', false, {}, []])(
    'an unsupported native site duration %j leaves the request pending without a grant',
    async (durationMinutes) => {
      const card = await cardRefusal();
      card.answer('site', { durationMinutes });
      await flush();
      expect(((await state()).siteAccess as any).credentials).toEqual([]);
      expect(card.sensitiveAuth.hasPending(7)).toBe(true);
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      card.answer('deny');
      await flush();
    },
  );

  it('only the native popup can read a value-free pending confirmation', async () => {
    const card = await cardRefusal();
    const listener = messageHandlers.find((h) => h !== internal)!;
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') };
    const reply = vi.fn();
    listener({ type: 'sensitive-confirm-read' }, sender, reply);
    await flush();
    expect(reply).toHaveBeenCalledWith({
      ok: true,
      value: { tabId: 7, spec: card.spec, locale: 'en' },
    });
    expect(chrome.windows.getLastFocused).toHaveBeenCalled();
    expect(chrome.tabs.query).toHaveBeenLastCalledWith({ active: true, windowId: 1 });
    expect(JSON.stringify(reply.mock.calls)).not.toContain('secret');
    for (const forged of [
      { ...sender, tab: { id: 7 } },
      { ...sender, tab: { id: 7 }, frameId: 3 },
      { ...sender, url: 'https://example.com/login' },
      { ...sender, url: chrome.runtime.getURL('sidepanel.html') },
      { ...sender, url: `${sender.url}?forged=1` },
      { ...sender, id: 'another-extension' },
      { id: chrome.runtime.id },
    ]) {
      const rejected = vi.fn();
      listener({ type: 'sensitive-confirm-read' }, forged, rejected);
      await flush();
      expect(rejected.mock.calls.some(([response]) => response?.value?.spec)).toBe(false);
      expect(card.sensitiveAuth.hasPending(7)).toBe(true);
    }
  });

  it('an authentic popup cannot decide another tab or an inactive target', async () => {
    const card = await cardRefusal();
    const listener = messageHandlers.find((h) => h !== internal)!;
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') };
    listener(
      {
        type: 'zylos-sensitive-auth-decision',
        tabId: 8,
        id: card.spec.id,
        nonce: card.spec.nonce,
        decision: 'site',
      },
      sender,
      () => {},
    );
    await flush();
    expect(card.sensitiveAuth.hasPending(7)).toBe(true);
    vi.mocked(
      chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([{ id: 8, windowId: 1 } as chrome.tabs.Tab]);
    card.answer('site');
    await flush();
    expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    expect(((await state()).siteAccess as any).credentials).toEqual([]);
  });

  it.each(['https://example.com/next', 'https://attacker.example/login'])(
    'a pending confirmation cannot authorize after the tab URL changed to %s',
    async (url) => {
      const card = await cardRefusal();
      vi.mocked(chrome.tabs.get as (tabId: number) => Promise<chrome.tabs.Tab>).mockResolvedValue({
        id: 7,
        windowId: 1,
        url,
      } as chrome.tabs.Tab);
      card.answer('site');
      await flush();
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      expect(((await state()).siteAccess as any).credentials).toEqual([]);
    },
  );

  it('a hash change keeps a confirmation bound to the same document', async () => {
    const card = await cardRefusal();
    vi.mocked(chrome.tabs.get as (tabId: number) => Promise<chrome.tabs.Tab>).mockResolvedValue({
      id: 7,
      windowId: 1,
      url: `${card.target.pageUrl}#step2`,
    } as chrome.tabs.Tab);
    card.answer('once');
    await flush();
    expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(true);
  });

  it.each(['gone', 'lost'] as const)(
    'a %s field cannot be authorized between validity checks',
    async (field) => {
      const card = await cardRefusal();
      executor.sensitiveTargetState.mockResolvedValueOnce(field);
      card.answer('site');
      await flush();
      expect(card.sensitiveAuth.hasPending(7)).toBe(false);
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      expect(((await state()).siteAccess as any).credentials).toEqual([]);
    },
  );

  it('a decision cannot authorize a request invalidated while its field is checked', async () => {
    const card = await cardRefusal();
    let finish!: (value: 'present') => void;
    executor.sensitiveTargetState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    card.answer('site');
    await flush();
    expect(finish).toBeTypeOf('function');
    card.sensitiveAuth.invalidateAll('navigation');
    finish('present');
    await flush();
    await flush();
    expect(card.sensitiveAuth.hasPending(7)).toBe(false);
    expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    expect(((await state()).siteAccess as any).credentials).toEqual([]);
  });

  it.each(['done', 'blocked'] as const)(
    'normal %s completion discards an unused one-time permission',
    async (kind) => {
      const card = await cardRefusal();
      card.answer('once');
      await flush();
      await flush();
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(true);
      await respond(card.ws, card.ws.last('agent-request')!, { kind, text: 'Task ended' }, 2);
      await flush();
      expect((await state()).loopActive).toBe(false);
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    },
  );

  it.each(['onCommitted', 'onHistoryStateUpdated'] as const)(
    'a top-frame %s navigation discards an unused permission before another write',
    async (event) => {
      const addListener = vi.fn();
      (chrome.webNavigation as any)[event] = { addListener };
      const card = await cardRefusal();
      card.answer('once');
      await flush();
      await flush();
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(true);
      const navigate = addListener.mock.calls[0]![0];
      navigate({ tabId: 7, frameId: 1 });
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(true);
      navigate({ tabId: 7, frameId: 0 });
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    },
  );

  it.each(['https://unrelated.example/login', undefined])(
    'a matching-token message with sender URL %s cannot decide a card from another origin',
    async (url) => {
      const card = await cardRefusal();
      const { spec } = card;
      const before = card.ws.frames.filter((f) => f.type === 'agent-request').length;
      const bar = messageHandlers.find((h) => h !== internal)!;
      try {
        bar(
          {
            type: 'zylos-sensitive-auth-decision',
            tabId: 7,
            id: spec.id,
            nonce: spec.nonce,
            decision: 'site',
          },
          { id: chrome.runtime.id, frameId: 0, tab: { id: 7 }, url },
          () => {},
        );
        await flush();
        await flush();
        expect(card.sensitiveAuth.hasPending(7)).toBe(true);
        expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
        expect(((await state()).siteAccess as any).credentials).toEqual([]);
        expect(card.ws.frames.filter((f) => f.type === 'agent-request')).toHaveLength(before);
      } finally {
        card.sensitiveAuth.invalidateAll('test-cleanup');
        await flush();
        await flush();
      }
    },
  );

  it('a failed credential save declines the card without a permission or a dangling wait', async () => {
    const card = await cardRefusal();
    let refusedWrites = 0;
    vi.mocked(chrome.storage.local.set).mockImplementation(async (obj) => {
      const siteAccess = (obj as Record<string, any>).siteAccess;
      if (siteAccess?.credentials?.some((entry: any) => entry.origin === 'https://example.com')) {
        refusedWrites++;
        throw new Error('Credential storage unavailable');
      }
      Object.assign(storage, obj);
    });
    try {
      card.answer('site');
      await flush();
      await flush();
      expect(refusedWrites).toBe(1);
      expect(card.sensitiveAuth.hasPending(7)).toBe(false);
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      expect(card.notes()).toMatchObject([{ permission: 'inline-confirm', status: 'declined' }]);
      expect(((await state()).siteAccess as any).credentials).toEqual([]);
      expect((storage.siteAccess as any)?.credentials ?? []).toEqual([]);
      expect((await state()).error).toBeTruthy();
    } finally {
      card.sensitiveAuth.invalidateAll('test-cleanup');
      await flush();
      await flush();
    }
  });

  it('an unanswered card expires with the sidebar fallback still available', async () => {
    const card = await validCard();
    try {
      const { REQUEST_TIMEOUT_MS } = await import('../../utils/sensitive-auth');
      // Exercise the background wait's actual expiry timer. The auth factory's
      // clock-driven sweep is covered separately with its injectable clock;
      // this case guards the unanswered round and usable sidebar fallback.
      await idle(card.ws, REQUEST_TIMEOUT_MS + 100);
      await flush();
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      expect(card.notes()).toMatchObject([{ permission: 'inline-confirm', status: 'unanswered' }]);
      expect((await state()).siteAccessSuggestion).toMatchObject({ sensitive: true });
    } finally {
      card.sensitiveAuth.invalidateAll('test-cleanup');
      await flush();
      await flush();
    }
  });

  it('an unavailable native popup returns the existing sidebar request with no permission', async () => {
    const executeScript = vi.fn(async (_: unknown) => [{ result: false }]);
    vi.mocked(chrome.action.openPopup).mockRejectedValueOnce(new Error('Popup unavailable'));
    const target = {
      tabId: 7,
      pageUrl: 'https://example.com/login',
      frameUrl: 'https://example.com/login',
      backendNodeId: 5,
      kind: 'password' as const,
    };
    const ws = await refusedField(
      undefined,
      async () => {
        (chrome as any).scripting = { executeScript };
      },
      true,
      { target, label: 'Password' },
    );
    const { sensitiveAuth } = await import('../../utils/sensitive-auth');
    expect(sensitiveAuth.hasPending(7)).toBe(false);
    expect(sensitiveAuth.allowedOnce(target)).toBe(false);
    expect((await state()).siteAccessSuggestion).toMatchObject({ sensitive: true });
    expect((ws.last('agent-request') as any).execution.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          permission: 'credential-entry',
          status: 'requested',
          origin: 'https://example.com',
        }),
      ]),
    );
  });

  it.each([
    {
      frameUrl: 'https://example.com/login',
      mode: 'credential',
      status: 'allowed-site',
      granted: true,
    },
    {
      frameUrl: 'https://login.other.test/frame',
      mode: 'mismatch',
      status: 'declined',
      granted: false,
    },
  ])(
    'a site answer from a $mode card yields $status and persists credentials only when allowed',
    async ({ frameUrl, mode, status, granted }) => {
      const executeScript = vi.fn(async (_: unknown) => [{ result: true }]);
      const target = {
        tabId: 7,
        pageUrl: 'https://example.com/login',
        frameUrl,
        backendNodeId: 5,
        kind: 'password' as const,
      };
      const ws = await refusedField(
        frameUrl,
        async () => {
          (chrome as any).scripting = { executeScript };
        },
        true,
        { target, label: 'Password' },
      );
      const { sensitiveAuth } = await import('../../utils/sensitive-auth');
      const spec = (await import('../../utils/sensitive-bar')).barSpec(
        sensitiveAuth.pendingRequests()[0]!,
        'en',
      );
      expect(spec.mode).toBe(mode);
      const { sitePasswordAllowed, siteOtpAllowed } = await import('../../utils/site-access');
      const origin = new URL(frameUrl).origin;
      expect(sitePasswordAllowed(frameUrl)).toBe(false);
      const before = ws.frames.filter((f) => f.type === 'agent-request').length;
      const bar = messageHandlers.find((h) => h !== internal)!;
      // Correct nonce and native popup sender: this reaches the mismatch
      // guard, rather than being rejected earlier as a forged message.
      bar(
        {
          type: 'zylos-sensitive-auth-decision',
          tabId: 7,
          id: spec.id,
          nonce: spec.nonce,
          decision: 'site',
        },
        { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') },
        () => {},
      );
      await flush();
      await flush();
      const results = (ws.last('agent-request') as any).execution.results as any[];
      expect(ws.frames.filter((f) => f.type === 'agent-request')).toHaveLength(before + 1);
      expect(results.filter((r) => r.permission === 'inline-confirm')).toMatchObject([{ status }]);
      expect(sensitiveAuth.hasPending(7)).toBe(false);
      expect(sensitiveAuth.allowedOnce(target)).toBe(false);
      // Assert the real side effect as well as the response: the state machine
      // may reject "site" after a buggy handler has already saved a credential.
      expect(sitePasswordAllowed(frameUrl)).toBe(granted);
      expect(siteOtpAllowed(frameUrl)).toBe(granted);
      const persisted = (storage.siteAccess as any)?.credentials ?? [];
      const published = ((await state()).siteAccess as any).credentials;
      if (granted) {
        expect(persisted).toMatchObject([{ origin, expiresAt: Date.now() + 60 * 60_000 }]);
        expect(published).toMatchObject([{ origin }]);
      } else {
        expect(persisted).toEqual([]);
        expect(published).toEqual([]);
        expect(sitePasswordAllowed(target.pageUrl)).toBe(false);
      }
    },
  );

  // The 500 ms validity check (#79 R5): a valid request keeps waiting; any change
  // ends the wait at once, drops the card and leaves no permission.
  async function validCard(frameUrl = 'https://example.com/login') {
    executor.controlLossRevision.mockReturnValue(0);
    const card = await cardRefusal(frameUrl);
    executor.currentControl.mockReturnValue({
      sessionId: 's',
      tabId: 7,
      tabIds: [7],
      windowId: 1,
      phase: 'ready',
    });
    executor.controlLossRevision.mockReturnValue(0);
    executor.sensitiveTargetState.mockResolvedValue('present');
    (chrome.tabs as any).get = vi.fn(async () => ({
      id: 7,
      windowId: 1,
      url: 'https://example.com/login',
    }));
    const rounds = () => card.ws.frames.filter((f) => f.type === 'agent-request').length;
    const before = rounds();
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    // Still valid after three checks: the task keeps waiting for the owner.
    expect(rounds()).toBe(before);
    expect(card.sensitiveAuth.hasPending(7)).toBe(true);
    return { ...card, rounds, before };
  }
  const endsWith = async (
    card: Awaited<ReturnType<typeof validCard>>,
    status: string,
    checkRounds = true,
  ) => {
    await vi.advanceTimersByTimeAsync(600);
    await flush();
    await flush();
    expect(card.sensitiveAuth.hasPending(7)).toBe(false);
    expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    if (checkRounds) expect(card.rounds()).toBe(card.before + 1);
    expect(card.notes().filter((n) => n.permission === 'inline-confirm')).toMatchObject([
      { status },
    ]);
    expect(card.executeScript).not.toHaveBeenCalled();
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: '' });
  };

  it('validity check: losing control of the tab ends the wait (debugger bar Cancel)', async () => {
    const card = await validCard();
    executor.controlLossRevision.mockReturnValue(1);
    await endsWith(card, 'withdrawn');
  });

  it('validity check: a rejected field check withdraws the prompt and cannot authorize a late answer', async () => {
    const card = await validCard();
    try {
      executor.sensitiveTargetState.mockRejectedValueOnce(new Error('Frame check unavailable'));
      await endsWith(card, 'withdrawn');
      expect(((await state()).siteAccess as any).credentials).toEqual([]);
      const answered = card.rounds();
      // A correct but late owner message must not resurrect the failed request.
      card.answer('once');
      await flush();
      expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
      expect(card.rounds()).toBe(answered);
    } finally {
      // Also settle a deliberately broken implementation before fake clocks and
      // extension globals disappear; a killed mutant must not leak real timers.
      card.sensitiveAuth.invalidateAll('test-cleanup');
      await flush();
      await flush();
    }
  });

  it('validity check: control moved to another tab ends the wait', async () => {
    const card = await validCard();
    executor.currentControl.mockReturnValue({
      sessionId: 's',
      tabId: 8,
      tabIds: [7, 8],
      windowId: 1,
      phase: 'ready',
    });
    // The control change itself may publish its own round; the card's note is one.
    await endsWith(card, 'withdrawn', false);
  });

  it('validity check: the site switched to read-only ends the wait', async () => {
    const card = await validCard();
    await ask({
      type: 'remote-site-access-grant',
      origin: 'https://example.com',
      mode: 'read-only',
      durationMinutes: 15,
    });
    await endsWith(card, 'withdrawn', false);
  });

  it('validity check: the field was removed or hidden, also in a frame', async () => {
    const card = await validCard();
    executor.sensitiveTargetState.mockResolvedValue('gone');
    await endsWith(card, 'page-changed');
    expect(executor.sensitiveTargetState).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 7, backendNodeId: 5 }),
    );
  });

  it('validity check: a lost field session withdraws the pending request', async () => {
    const card = await validCard();
    executor.sensitiveTargetState.mockResolvedValue('lost');
    try {
      await endsWith(card, 'withdrawn');
    } finally {
      card.sensitiveAuth.invalidateAll('test-cleanup');
      await flush();
      await flush();
    }
  });

  it('validity check: the tab navigated away ends the wait', async () => {
    const card = await validCard();
    (chrome.tabs as any).get = vi.fn(async () => ({ id: 7, url: 'https://example.com/next' }));
    await endsWith(card, 'page-changed');
  });

  it('validity check: a credential entry added in settings answers the card as site', async () => {
    const card = await validCard();
    expect(
      (
        await ask({
          type: 'remote-site-credential-add',
          origin: 'https://example.com',
          durationMinutes: 60,
        })
      ).ok,
    ).toBe(true);
    await endsWith(card, 'allowed-site');
  });

  it('validity check: settings may grant a different site but cannot turn its cross-site card into a site answer', async () => {
    const card = await validCard('https://login.other.test/frame');
    try {
      expect(
        (
          await ask({
            type: 'remote-site-credential-add',
            origin: 'https://login.other.test',
            durationMinutes: 60,
          })
        ).ok,
      ).toBe(true);
      await endsWith(card, 'withdrawn');
      // This separate explicit settings grant is retained; the in-page request
      // itself was withdrawn, not answered as a same-site card.
      expect(((await state()).siteAccess as any).credentials).toMatchObject([
        { origin: 'https://login.other.test' },
      ]);
    } finally {
      card.sensitiveAuth.invalidateAll('test-cleanup');
      await flush();
      await flush();
    }
  });

  it.each(['https://news.example/', 'about:blank', 'chrome://newtab/', 'chrome://version/'])(
    'a refusal with %s in front tells the Agent to open the task tab',
    async (activeUrl) => {
      const executeScript = vi.fn(async (_: unknown) => [{ result: true }]);
      const ws = await bootConnected();
      (chrome as any).scripting = { executeScript };
      const request = await selectPage(ws);
      const tab = { id: 7, windowId: 1, url: 'https://example.com/login' } as chrome.tabs.Tab;
      executor.currentGrant.mockReturnValue({ ...tab, title: 'Login' } as any);
      // The owner is looking at another tab of the same window.
      vi.mocked(
        chrome.tabs.query as (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
      ).mockResolvedValue([{ id: 9, windowId: 1, url: activeUrl } as chrome.tabs.Tab]);
      vi.mocked(chrome.webNavigation.getFrame).mockResolvedValue({
        documentId: 'doc-9',
        url: activeUrl,
      } as any);
      executor.execute.mockImplementationOnce(async () => {
        const error = Object.assign(new Error('OTP fields are handled by the user'), {
          code: 'SENSITIVE_INPUT',
        });
        Object.defineProperty(error, 'targetField', { value: true });
        Object.defineProperty(error, 'confirm', {
          value: {
            target: {
              tabId: 7,
              pageUrl: tab.url,
              frameUrl: tab.url,
              backendNodeId: 5,
              kind: 'otp',
            },
            label: 'Code',
          },
        });
        throw error;
      });
      await respond(ws, request, {
        kind: 'actions',
        actions: [{ method: 'fill', params: { ref: 'e1', text: '123456' } }],
      });
      await flush();
      await flush();
      const results = (ws.last('agent-request') as any).execution.results as any[];
      expect(results.filter((r) => r.method === 'owner-permission')).toMatchObject([
        { permission: 'inline-confirm', status: 'tab-not-visible', origin: 'https://example.com' },
      ]);
      expect(executeScript).not.toHaveBeenCalled();
      expect((await state()).siteAccessSuggestion).toBeUndefined();
      const { sensitiveAuth } = await import('../../utils/sensitive-auth');
      expect(sensitiveAuth.hasPending(7)).toBe(false);
    },
  );

  it('an answer on the card also ends the sidebar prompt, with one note', async () => {
    const { answer, notes } = await cardRefusal();
    expect((await state()).siteAccessSuggestion).toMatchObject({ sensitive: true });
    answer('once');
    await flush();
    await flush();
    expect(notes()).toMatchObject([{ permission: 'inline-confirm', status: 'allowed-once' }]);
    // Nothing is left in the sidebar to contradict the answer.
    expect((await state()).siteAccessSuggestion).toBeUndefined();
  });

  it('Stop drops an unused one-time grant, so a new task must ask again', async () => {
    const { answer, sensitiveAuth, target } = await cardRefusal();
    answer('once');
    await flush();
    await flush();
    expect(sensitiveAuth.allowedOnce(target)).toBe(true);
    await ask({ type: 'remote-stop' });
    await flush();
    expect(sensitiveAuth.allowedOnce(target)).toBe(false);
    expect(sensitiveAuth.allowedOnce({ ...target, kind: 'otp' })).toBe(false);
  });

  it('a new owner message ends the wait, removes the card and grants nothing', async () => {
    const { ws, executeScript, sensitiveAuth, target, notes } = await cardRefusal();
    const before = ws.frames.filter((f) => f.type === 'agent-request').length;
    expect(sensitiveAuth.hasPending(7)).toBe(true);
    expect((await ask({ type: 'remote-chat-send', text: 'Use SMS instead' })).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    await flush();
    expect(sensitiveAuth.hasPending(7)).toBe(false);
    expect(sensitiveAuth.allowedOnce(target)).toBe(false);
    // Capturing the new owner's page context is legitimate; confirmation UI
    // must never be sent into the page as an executeScript argument.
    expect(
      executeScript.mock.calls.some(([call]: any[]) =>
        call.args?.some((arg: any) => arg?.nonce || arg?.mode === 'credential'),
      ),
    ).toBe(false);
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: '' });
    expect(ws.frames.filter((f) => f.type === 'agent-request').length).toBeGreaterThan(before);
    expect(notes().filter((n) => n.permission === 'inline-confirm')).toEqual([]);
  });

  it('closing the native popup or sending gone leaves the request pending and grants nothing', async () => {
    const card = await cardRefusal();
    const before = card.ws.frames.filter((f) => f.type === 'agent-request').length;
    card.answer('gone');
    await flush();
    await flush();
    expect(card.sensitiveAuth.hasPending(7)).toBe(true);
    expect(card.sensitiveAuth.allowedOnce(card.target)).toBe(false);
    expect(card.ws.frames.filter((f) => f.type === 'agent-request')).toHaveLength(before);
    expect(((await state()).siteAccess as any).credentials).toEqual([]);
  });

  it('a sidebar answer settles a pending card with exactly one note', async () => {
    const executeScript = vi.fn(async (_: unknown) => [{ result: true }]);
    const ws = await refusedField(
      undefined,
      async () => {
        (chrome as any).scripting = { executeScript };
      },
      true,
      {
        target: {
          tabId: 7,
          pageUrl: 'https://example.com/login',
          frameUrl: 'https://example.com/login',
          backendNodeId: 5,
          kind: 'password',
        },
        label: 'Password',
      },
    );
    const before = ws.frames.filter((f) => f.type === 'agent-request').length;
    const suggestion = (await state()).siteAccessSuggestion as any;
    expect(suggestion).toMatchObject({ sensitive: true });
    const granted = await ask({
      type: 'remote-site-credential-grant',
      target: suggestion.target,
      origin: suggestion.target.origin,
      durationMinutes: 60,
    });
    expect(granted.ok).toBe(true);
    await flush();
    await flush();
    // The round no longer waits two minutes; the card is removed.
    const answered = ws.last('agent-request')! as any;
    expect(ws.frames.filter((f) => f.type === 'agent-request').length).toBe(before + 1);
    const owner = (answered.execution.results as any[]).filter(
      (r) => r.method === 'owner-permission',
    );
    expect(owner).toMatchObject([{ permission: 'inline-confirm', status: 'allowed-site' }]);
    expect(executeScript).not.toHaveBeenCalled();
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: '' });
  });

  it('does not offer a credential grant for a focus-chain refusal (#68 R3 P2-C)', async () => {
    // e.g. Tab while a third-party frame holds focus on its own password field.
    const ws = await refusedField('https://third-party.example/frame', undefined, false);
    expect((await state()).siteAccessSuggestion).toBeUndefined();
    const refused = ws.last('agent-request')! as any;
    expect(JSON.stringify(refused.execution.results)).toContain('SENSITIVE_INPUT');
    expect(JSON.stringify(refused.execution.results)).not.toContain('owner-permission');
  });

  it('offers a separate credential-entry grant after a refused field; granting keeps the task (#68)', async () => {
    await refusedField();
    const suggestion = (await state()).siteAccessSuggestion as any;
    expect(suggestion).toMatchObject({
      target: { origin: 'https://example.com', documentId: 'doc-1' },
      mode: 'interactive',
      sensitive: true,
    });
    expect(suggestion).not.toHaveProperty('credentialOrigin');
    // Only the owner's click in the extension UI grants it.
    expect(((await state()).siteAccess as any).credentials).toHaveLength(0);
    executor.release.mockClear();
    const granted = await ask({
      type: 'remote-site-credential-grant',
      target: suggestion.target,
      origin: suggestion.target.origin,
      durationMinutes: 1440,
    });
    expect(granted.ok).toBe(true);
    // Widening keeps the running task so the Agent can retry the fill.
    expect(executor.release).not.toHaveBeenCalled();
    const access = (await state()).siteAccess as any;
    expect(access.credentials).toMatchObject([{ origin: 'https://example.com' }]);
    // The site rule is not created or changed by the credential grant.
    expect(access.grants).toHaveLength(0);
    // Revoking narrows access and stops the task first.
    const revoked = await ask({
      type: 'remote-site-credential-revoke',
      id: access.credentials[0].id,
    });
    expect(revoked.ok).toBe(true);
    expect(executor.release).toHaveBeenCalledWith(true, false, 'consent_changed');
    expect(((await state()).siteAccess as any).credentials).toHaveLength(0);
    expect(((await state()).siteAccess as any).audit.map((event: any) => event.action)).toEqual(
      expect.arrayContaining(['grant-credential', 'revoke-credential']),
    );
  });

  it('tells the Agent about the prompt and the owner answer in the next execution results (#68)', async () => {
    const ws = await refusedField();
    const owner = (request: any) =>
      (request.execution.results as any[]).filter((r) => r.method === 'owner-permission');
    const refused = ws.last('agent-request')! as any;
    expect(JSON.stringify(refused.execution.results)).toContain('SENSITIVE_INPUT');
    expect(owner(refused)).toMatchObject([
      { status: 'requested', permission: 'credential-entry', origin: 'https://example.com' },
    ]);
    const suggestion = (await state()).siteAccessSuggestion as any;
    executor.release.mockClear();
    expect(
      (
        await ask({
          type: 'remote-site-credential-grant',
          target: suggestion.target,
          origin: 'https://example.com',
          durationMinutes: null,
        })
      ).ok,
    ).toBe(true);
    expect(executor.release).not.toHaveBeenCalled();
    expect(((await state()).siteAccess as any).credentials).toMatchObject([
      { origin: 'https://example.com', expiresAt: null },
    ]);
    // Nothing is pushed by itself; it rides on the next round's results, once.
    await respond(
      ws,
      refused,
      { kind: 'actions', actions: [{ method: 'find', params: { selector: 'input' } }] },
      2,
    );
    const next = ws.last('agent-request')! as any;
    expect(next.id).not.toBe(refused.id);
    expect(owner(next)).toMatchObject([{ status: 'allowed', origin: 'https://example.com' }]);
    expect(owner(next)[0].note).toContain('until revoked');
    expect(next.execution.results.at(-1)).toEqual({ ran: 'find' });
    expect(next.execution.instructions).toContain('https://example.com');
  });

  it('"don\'t allow" clears only the prompt: no grant, no release, the Agent is told (#68)', async () => {
    const ws = await refusedField();
    const refused = ws.last('agent-request')! as any;
    const suggestion = (await state()).siteAccessSuggestion as any;
    executor.release.mockClear();
    // Another page's dismissal does nothing.
    await ask({
      type: 'remote-site-credential-dismiss',
      target: { ...suggestion.target, documentId: 'other' },
    });
    expect((await state()).siteAccessSuggestion).toEqual(suggestion);
    const dismissed = await ask({
      type: 'remote-site-credential-dismiss',
      target: suggestion.target,
    });
    expect(dismissed.ok).toBe(true);
    expect((await state()).siteAccessSuggestion).toBeUndefined();
    expect(executor.release).not.toHaveBeenCalled();
    expect((await state()).loopActive).toBe(true);
    const access = (await state()).siteAccess as any;
    expect(access.credentials).toHaveLength(0);
    expect(access.grants).toHaveLength(0);
    await respond(
      ws,
      refused,
      { kind: 'actions', actions: [{ method: 'find', params: { selector: 'input' } }] },
      2,
    );
    const next = ws.last('agent-request')! as any;
    expect(next.execution.results).toEqual([
      expect.objectContaining({
        method: 'owner-permission',
        status: 'declined',
        origin: 'https://example.com',
      }),
      { ran: 'find' },
    ]);
  });

  it('settings page adds a 30-day credential entry for an exact origin only (#68)', async () => {
    await bootConnected();
    executor.release.mockClear();
    // Invalid requests are rejected by the panel schema before reaching the handler.
    for (const [origin, durationMinutes] of [
      ['https://example.com/login', 43200],
      ['*.example.com', 43200],
      ['example.com', 43200],
      ['https://example.com', 43201],
    ] as const)
      expect(
        remoteRequestSchema.safeParse({
          type: 'remote-site-credential-add',
          origin,
          durationMinutes,
        }).success,
      ).toBe(false);
    const added = await ask({
      type: 'remote-site-credential-add',
      origin: 'https://example.com',
      durationMinutes: 43200,
    });
    expect(added.ok).toBe(true);
    expect(executor.release).not.toHaveBeenCalled();
    const access = (await state()).siteAccess as any;
    expect(access.grants).toHaveLength(0);
    expect(access.credentials).toHaveLength(1);
    expect(access.credentials[0]).toMatchObject({ origin: 'https://example.com' });
    expect(access.credentials[0].expiresAt - access.credentials[0].createdAt).toBe(43200 * 60_000);
  });

  it('targets the refusing frame origin when an embedded frame refused the field (#68)', async () => {
    await refusedField('https://login.widget.example:8443/embed?session=private');
    const suggestion = (await state()).siteAccessSuggestion as any;
    expect(suggestion).toMatchObject({
      target: { origin: 'https://example.com' },
      sensitive: true,
      credentialOrigin: 'https://login.widget.example:8443',
    });
    expect(JSON.stringify(suggestion)).not.toContain('private');
    // An origin that is neither the page nor the refused frame is refused.
    expect(
      (
        await ask({
          type: 'remote-site-credential-grant',
          target: suggestion.target,
          origin: 'https://login.widget.example',
          durationMinutes: 1440,
        })
      ).ok,
    ).toBe(false);
    executor.release.mockClear();
    expect(
      (
        await ask({
          type: 'remote-site-credential-grant',
          target: suggestion.target,
          origin: suggestion.credentialOrigin,
          durationMinutes: 10080,
        })
      ).ok,
    ).toBe(true);
    expect(executor.release).not.toHaveBeenCalled();
    expect(((await state()).siteAccess as any).credentials).toMatchObject([
      { origin: 'https://login.widget.example:8443' },
    ]);
  });

  it('does not suggest credential entry for a refusing frame on a denied origin', async () => {
    await refusedField('https://evil.example/embed', async () => {
      await ask({
        type: 'remote-site-access-grant',
        origin: 'https://evil.example',
        mode: 'denied',
        durationMinutes: null,
      });
    });
    expect((await state()).siteAccessSuggestion).toBeUndefined();
  });

  it('retains a started operation result, queues its next request and never repeats a decision', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await selectPage(ws);
    ack(ws, request);
    let finish!: () => void;
    executor.execute.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { ran: 'find' };
    });
    const decision = {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' } }],
    };
    await respond(ws, request, decision);
    expect(executor.execute).toHaveBeenCalledTimes(1);
    ws.serverClose(1006);
    finish();
    await flush();
    expect((await state()).loopActive).toBe(true);
    const next = await reconnect();
    const nextRequest = next.last('agent-request')!;
    expect(nextRequest.id).not.toBe(request.id);
    expect(nextRequest.taskId).toBe(request.taskId);
    await respond(next, request, decision, 2);
    expect(next.last('resp')!.result).toEqual({ accepted: true, replayed: true });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    await respond(next, request, { kind: 'done', text: 'Changed' }, 3);
    expect(next.last('error')!.code).toBe('DECISION_CONFLICT');
  });
  it('pauses the next operation of a batch and lets stop cancel that continuation', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await selectPage(ws);
    executor.execute.mockClear();
    executor.execute.mockImplementationOnce(async () => {
      ws.serverClose(1006);
      return { ran: 'fill' };
    });
    await respond(ws, request, {
      kind: 'actions',
      actions: [
        { method: 'fill', params: { ref: 'e1', text: 'a' } },
        { method: 'fill', params: { ref: 'e2', text: 'b' } },
      ],
    });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    await ask({ type: 'remote-stop' });
    const next = await reconnect();
    expect((next.last('hello')!.resume as { phase: string }).phase).toBe('terminal');
    expect(next.last('agent-turn-end')!.status).toBe('stopped');
    expect(next.last('agent-request')).toBeUndefined();
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect((await state()).loopActive).toBe(false);
  });
  it('replays a terminal receipt after its acknowledgement was lost', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ack(ws, request);
    await respond(ws, request, { kind: 'done', text: 'Answer' });
    const terminal = ws.last('agent-turn-end')!;
    ws.serverClose(1006);
    const next = await reconnect();
    expect(next.last('agent-turn-end')).toEqual(terminal);
    expect((await state()).chat).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'Answer' })]),
    );
    expect(executor.execute).not.toHaveBeenCalled();
  });
  it('retains latest steering and rejects an old goal after reconnect', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ack(ws, request);
    expect((await ask({ type: 'remote-chat-send', text: 'Only read, do not click' })).ok).toBe(
      true,
    );
    const input = ws.last('agent-input')!;
    ws.serverClose(1006);
    const next = await reconnect();
    expect(next.last('agent-input')).toEqual(input);
    await respond(next, request, { kind: 'done', text: 'Old goal' });
    expect((await state()).loopActive).toBe(true);
    expect(next.last('agent-request')!.id).not.toBe(request.id);
    expect(executor.execute).not.toHaveBeenCalled();
  });
  it('does not start the next task until the previous terminal receipt is acknowledged', async () => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ack(ws, request);
    await respond(ws, request, { kind: 'done', text: 'First answer' });
    const terminal = ws.last('agent-turn-end')!;
    expect((await state()).completionPending).toBe(true);
    const second = await ask({ type: 'remote-chat-send', text: 'Second task' });
    expect(second).toMatchObject({ ok: false, error: 'ui.error.taskCompletionPending' });
    expect(ws.last('agent-request')!.id).toBe(request.id);
    ack(ws, terminal);
    expect((await state()).completionPending).toBe(false);
    const next = await begin(ws, 'Second task');
    expect(next.taskId).not.toBe(request.taskId);
  });
  it.each(['rejected', 'fresh', 'wrong-epoch'])('fails closed for %s recovery', async (mode) => {
    const ws = await bootConnected(false, false, true, true);
    const request = await begin(ws);
    ws.serverClose(1006);
    const next = await reconnect(
      mode === 'wrong-epoch' ? 'resumed' : mode,
      mode === 'wrong-epoch' ? '22222222-2222-4222-8222-222222222222' : undefined,
    );
    expect((await state()).loopActive).toBe(false);
    expect((await state()).recovery).toBe('failed');
    expect(next.last('agent-request')).toBeUndefined();
    await respond(next, request, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://example.com' } }],
    });
    expect(next.readyState).toBe(3);
    expect(executor.execute).not.toHaveBeenCalled();
  });
  it('expires recovery once and keeps the failure in durable localized history', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(120001);
    expect((await state()).loopActive).toBe(false);
    expect((await state()).recovery).toBe('failed');
    expect(storage.remoteChatLog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          notice: { kind: 'request-failed', code: 'TASK_RECOVERY_EXPIRED' },
        }),
      ]),
    );
  });
  it.each([4001, 4002, 4004])('does not resume terminal close %s', async (code) => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(code);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(1);
    expect((await state()).loopActive).toBe(false);
  });
  it('allows one fresh reconnect after rejection without retaining the old task', async () => {
    const ws = await bootConnected(false, false, true, true);
    const old = await begin(ws);
    ws.serverClose(4005);
    const next = await reconnect('fresh');
    expect(next.last('hello')!.resume).toBeUndefined();
    expect(next.last('agent-request')).toBeUndefined();
    expect((await state()).loopActive).toBe(false);
    expect((await state()).recovery).toBe('failed');
    await respond(next, old, { kind: 'done', text: 'Stale' });
    expect(next.last('error')!.code).toBe('STALE_DECISION');
    const fresh = await begin(next, 'New task');
    expect(fresh.taskId).not.toBe(old.taskId);
  });
  it('does not loop when the single fresh reconnect is rejected again', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(4005);
    await vi.advanceTimersByTimeAsync(1600);
    const next = sockets.at(-1)!;
    next.open();
    expect(next.last('hello')!.resume).toBeUndefined();
    next.serverClose(4005);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(2);
    expect((await state()).loopActive).toBe(false);
  });
  it('true control loss while disconnected ends the task instead of reviving it', async () => {
    const ws = await bootConnected(false, false, true, true);
    await selectPage(ws);
    const notify = executor.onState.mock.calls[0]![0] as () => void;
    executor.currentControl.mockReturnValue({
      sessionId: 'session',
      tabId: 3,
      tabIds: [3],
      phase: 'ready',
    });
    notify();
    ws.serverClose(1006);
    executor.currentControl.mockReturnValue(null);
    notify();
    const next = await reconnect();
    expect(next.last('agent-turn-end')!.status).toBe('interrupted');
    expect(next.last('agent-request')).toBeUndefined();
    expect((await state()).loopActive).toBe(false);
  });
  it('configuration revocation drops recovery payloads and starts a fresh handshake', async () => {
    const ws = await bootConnected(false, false, true, true);
    await begin(ws);
    ws.serverClose(1006);
    await ask({ type: 'remote-set-enabled', enabled: false });
    expect((await state()).loopActive).toBe(false);
    await ask({ type: 'remote-set-enabled', enabled: true });
    const next = sockets.at(-1)!;
    next.open();
    expect(next.last('hello')!.resume).toBeUndefined();
    expect(next.last('agent-request')).toBeUndefined();
  });
  it('correlates task and operation lifecycle without logging task text or tool arguments', async () => {
    const ws = await bootConnected();
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    const request = await begin(ws, 'PRIVATE_TASK_INPUT');
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://private.example/?token=PRIVATE_URL' } }],
    });
    await respond(ws, ws.last('agent-request')!, { kind: 'done', text: 'PRIVATE_OUTPUT' });
    ws.receive({ type: 'req', id: 999, method: 'diagnostics.get', params: {} });
    await flush();
    const result = ws.last('resp')!.result as { events: any[] };
    const start = result.events.find((e) => e.event === 'task-start');
    expect(start.task).toBeTypeOf('number');
    const operation = result.events.find(
      (e) => e.event === 'operation-start' && e.method === 'open',
    );
    expect(operation.task).toBe(start.task);
    expect(result.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'operation-result',
          task: start.task,
          op: operation.op,
          method: 'open',
        }),
        expect.objectContaining({ event: 'task-end', task: start.task, status: 'done' }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(JSON.stringify(result)).not.toContain(request.taskId as string);
  });
  it('revokes diagnostic sharing before persisting a different recipient', async () => {
    await bootConnected();
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    const writes: string[] = [];
    vi.mocked(chrome.storage.local.set).mockImplementation(async (obj: Record<string, unknown>) => {
      if (obj.remoteConfig) {
        expect(storage['remote-diagnostics-enabled']).toBe(false);
        writes.push('config');
      }
      if (obj['remote-diagnostics-enabled'] === false) writes.push('disable');
      Object.assign(storage, obj);
    });
    const result = await ask({
      type: 'remote-save',
      relayUrl: 'ws://127.0.0.1:9999/ext',
      key: 'b'.repeat(64),
    });
    expect(result.ok).toBe(true);
    expect(writes.indexOf('disable')).toBeLessThan(writes.indexOf('config'));
  });
  it('serializes a recipient change against a second panel enabling diagnostics', async () => {
    await bootConnected();
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    let resume!: () => void;
    let firstDisable = true;
    const writes: string[] = [];
    vi.mocked(chrome.storage.local.set).mockImplementation(async (obj: Record<string, unknown>) => {
      if (obj['remote-diagnostics-enabled'] === false && firstDisable) {
        firstDisable = false;
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      }
      if (obj.remoteConfig) {
        expect(storage['remote-diagnostics-enabled']).toBe(false);
        writes.push('config');
      }
      if (obj['remote-diagnostics-enabled'] === true) writes.push('enable');
      Object.assign(storage, obj);
    });
    const changing = ask({
      type: 'remote-save',
      relayUrl: 'ws://127.0.0.1:9999/ext',
      key: 'b'.repeat(64),
    });
    await flush();
    const enabling = ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    await flush();
    expect(writes).toEqual([]);
    resume();
    expect((await changing).ok).toBe(true);
    expect((await enabling).ok).toBe(true);
    expect(writes).toEqual(['config', 'enable']);
  });
  it('reads diagnostics without control and cannot enable them through remote requests', async () => {
    const ws = await bootConnected();
    ws.receive({ type: 'req', id: 501, method: 'diagnostics.get', params: {} });
    await flush();
    expect(ws.last('resp')).toMatchObject({
      id: 501,
      result: { enabled: false, events: [], version: '0.17.0' },
    });
    ws.receive({ type: 'req', id: 502, method: 'diagnostics.get', params: { enabled: true } });
    await flush();
    expect(ws.last('error')).toMatchObject({ id: 502, code: 'BAD_PARAMS' });
    expect(executor.execute).not.toHaveBeenCalled();
    expect(executor.release).not.toHaveBeenCalled();
    expect((await ask({ type: 'remote-diagnostics-set-enabled', enabled: true })).ok).toBe(true);
    ws.receive({ type: 'req', id: 503, method: 'diagnostics.get', params: {} });
    await flush();
    expect(ws.last('resp')).toMatchObject({
      id: 503,
      result: {
        enabled: true,
        events: expect.arrayContaining([expect.objectContaining({ event: 'enabled' })]),
      },
    });
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: false });
    ws.receive({ type: 'req', id: 504, method: 'diagnostics.get', params: {} });
    await flush();
    expect(ws.last('resp')).toMatchObject({ id: 504, result: { enabled: false, events: [] } });
  });
  it('lets a slow browser action finish within its default budget without replay', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    let complete!: () => void;
    executor.execute.mockImplementationOnce(async (command, deadline) => {
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      if (Date.now() > deadline)
        throw Object.assign(new Error('Expired'), { code: 'COMMAND_EXPIRED' });
      return { ran: command.op };
    });
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' } }],
    });
    const pingTimer = setInterval(() => ws.receive({ type: 'ping', ts: Date.now() }), 17000);
    await vi.advanceTimersByTimeAsync(59_000);
    clearInterval(pingTimer);
    expect(ws.last('agent-request')!.id).toBe(request.id);
    expect((await state()).loopActive).toBe(true);
    complete();
    await flush();
    expect(ws.last('agent-request')!.id).not.toBe(request.id);
    expect(ws.last('agent-request')!.execution).toMatchObject({ results: [{ ran: 'find' }] });
    expect(executor.execute).toHaveBeenCalledOnce();
  });
  it('ends a never-settling browser action with OPERATION_TIMEOUT instead of hanging', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    // A Chrome debugger promise that never settles after a page re-render.
    executor.execute.mockImplementationOnce(() => new Promise(() => {}));
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' } }],
    });
    const pingTimer = setInterval(() => ws.receive({ type: 'ping', ts: Date.now() }), 17000);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(
      ws.frames.some((f) => f.type === 'agent-event' && f.phase === 'end' && f.method === 'find'),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    clearInterval(pingTimer);
    await flush();
    // The real round runner turns this error into round evidence for the next request.
    expect(
      ws.frames.find((f) => f.type === 'agent-event' && f.phase === 'end' && f.method === 'find'),
    ).toMatchObject({ error: { code: 'OPERATION_TIMEOUT' } });
    expect(executor.abandonTarget).toHaveBeenCalled();
  });
  it('an Agent timeoutMs override extends the budget for that one action', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    executor.execute.mockImplementationOnce(() => new Promise(() => {}));
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' }, timeoutMs: 120_000 }],
    });
    const pingTimer = setInterval(() => ws.receive({ type: 'ping', ts: Date.now() }), 17000);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(
      ws.frames.some((f) => f.type === 'agent-event' && f.phase === 'end' && f.method === 'find'),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    clearInterval(pingTimer);
    await flush();
    expect(
      ws.frames.find((f) => f.type === 'agent-event' && f.phase === 'end' && f.method === 'find'),
    ).toMatchObject({
      error: { code: 'OPERATION_TIMEOUT', message: expect.stringContaining('120s') },
    });
  });
  it.each([999, 300_001, 1500.5, '60000'])(
    'rejects timeoutMs %s with BAD_DECISION instead of clamping',
    async (timeoutMs) => {
      const ws = await bootConnected();
      const request = await selectPage(ws);
      await respond(
        ws,
        request,
        {
          kind: 'actions',
          actions: [{ method: 'find', params: { selector: 'table' }, timeoutMs }],
        },
        41,
      );
      const reply = ws.frames.find((f) => f.id === 41);
      expect(reply).toMatchObject({ type: 'error', code: 'BAD_DECISION' });
      expect(reply?.message).toContain('timeoutMs');
      expect(executor.execute).not.toHaveBeenCalled();
    },
  );
  it('agent-cancel abandons the executing request and asks for a fresh decision', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    executor.execute.mockImplementationOnce(() => new Promise(() => {}));
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' } }],
    });
    ws.receive({ type: 'req', id: 7, method: 'agent-cancel', params: { id: 'stale' } });
    await flush();
    expect(ws.frames.find((f) => f.id === 7)).toMatchObject({
      type: 'resp',
      result: { cancelled: false },
    });
    expect(ws.last('agent-request')!.id).toBe(request.id);
    ws.receive({
      type: 'req',
      id: 8,
      method: 'agent-cancel',
      params: { id: request.id, reason: 'caller timeout' },
    });
    await flush();
    const next = ws.last('agent-request')!;
    expect(next.id).not.toBe(request.id);
    expect(ws.frames.find((f) => f.id === 8)).toMatchObject({ result: { cancelled: true } });
    expect(JSON.stringify(next.execution)).toContain('OPERATION_CANCELLED');
    expect((await state()).loopActive).toBe(true);
  });
  it('correlates direct input receipts and stops instead of silently dropping failed owner input', async () => {
    const ws = await bootConnected();
    const original = await begin(ws, 'First task');
    await ask({ type: 'remote-chat-send', text: 'New requirement' });
    const input = ws.last('agent-input')!;
    expect(input).toMatchObject({ taskId: original.taskId, sequence: 1 });
    expect(ws.last('agent-request')!.id).toBe(original.id);
    ws.receive({
      type: 'agent-input-status',
      taskId: 'wrong-task',
      inputId: input.id,
      state: 'failed',
    });
    await flush();
    expect((await state()).chatBusy).toBe(true);
    ws.receive({
      type: 'agent-input-status',
      taskId: original.taskId,
      inputId: input.id,
      state: 'failed',
      code: 'C4_DELIVERY_FAILED',
    });
    await flush();
    expect((await state()).chatBusy).toBe(false);
    expect(ws.last('agent-turn-end')).toMatchObject({ status: 'interrupted' });
    expect(((await state()).chat as ChatEntry[]).find((e) => e.id === input.id)).toMatchObject({
      delivery: 'failed',
      steerStatus: 'interrupted',
    });
  });
  it('does not report an accepted steering update as unsent when history persistence fails', async () => {
    const ws = await bootConnected();
    const original = await begin(ws, 'First task');
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('quota'));
    const result = await ask({ type: 'remote-chat-send', text: 'Additional requirement' });
    expect(result.ok).toBe(true);
    expect(result.value?.error).toBe('ui.error.chatSaveFailed');
    await respond(ws, original, { kind: 'done', text: 'Old answer' });
    expect(ws.last('agent-input')).toMatchObject({
      message: { content: [{ text: 'Additional requirement' }] },
    });
    expect(ws.last('agent-request')).not.toHaveProperty('updates');
  });
  it('rejects steering to an older relay without replacing the current task', async () => {
    const ws = await bootConnected(false, false, false);
    const original = await begin(ws, 'First task');
    expect(await ask({ type: 'remote-chat-send', text: 'Update' })).toEqual({
      ok: false,
      error: 'ui.error.steerUnsupported',
    });
    expect(ws.last('agent-request')!.taskId).toBe(original.taskId);
  });
  it('preserves a follow-up that arrives during final cleanup as the next task', async () => {
    const ws = await bootConnected();
    const original = await begin(ws, 'First task');
    let finish!: () => void;
    executor.completeTask.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    await respond(ws, original, { kind: 'done', text: 'First answer' });
    const followup = ask({ type: 'remote-chat-send', text: 'Next task' });
    await flush();
    expect(ws.last('agent-request')!.id).toBe(original.id);
    finish();
    await flush();
    expect((await followup).ok).toBe(true);
    expect(ws.last('agent-request')!.taskId).not.toBe(original.taskId);
    expect(ws.last('agent-request')!.round).toBe(1);
  });
  it('stops locally immediately and holds new sends until the correlated Agent interrupt receipt', async () => {
    const ws = await bootConnected(false, true);
    const request = await begin(ws);
    const stopped = ask({ type: 'remote-stop' });
    await flush();
    expect(executor.release).toHaveBeenCalledOnce();
    expect(ws.last('agent-turn-end')).toMatchObject({
      taskId: request.taskId,
      status: 'stopped',
      interrupt: true,
    });
    expect(await state()).toMatchObject({ loopActive: false, chatBusy: true, stopping: true });
    const duplicate = ask({ type: 'remote-stop' });
    expect(await ask({ type: 'remote-chat-send', text: 'too soon' })).toMatchObject({
      ok: false,
      error: 'ui.error.chatBusy',
    });
    ws.receive({ type: 'agent-stop-result', taskId: 'wrong', ok: true });
    await flush();
    expect((await state()).stopping).toBe(true);
    ws.receive({ type: 'ping', ts: 123 });
    await flush();
    expect(ws.last('pong')!.ts).toBe(123);
    ws.receive({ type: 'agent-stop-result', taskId: request.taskId, ok: true });
    expect((await stopped).ok).toBe(true);
    expect((await duplicate).ok).toBe(true);
    expect(executor.release).toHaveBeenCalledOnce();
    expect(await state()).toMatchObject({ loopActive: false, chatBusy: false, stopping: false });
    await begin(ws, 'next task');
    await respond(ws, request, { kind: 'done', text: 'late old reply' });
    expect((storage.remoteChatLog as ChatEntry[]).some((m) => m.text === 'late old reply')).toBe(
      false,
    );
  });
  it.each(['failure', 'timeout', 'disconnect'] as const)(
    'reports an unconfirmed Agent stop on %s while revoking the browser',
    async (mode) => {
      const ws = await bootConnected(false, true);
      const request = await begin(ws);
      const stopped = ask({ type: 'remote-stop' });
      await flush();
      if (mode === 'failure')
        ws.receive({ type: 'agent-stop-result', taskId: request.taskId, ok: false });
      else {
        if (mode === 'disconnect') ws.serverClose(4001);
        await vi.advanceTimersByTimeAsync(11000);
      }
      expect((await stopped).ok).toBe(true);
      expect(await state()).toMatchObject({
        loopActive: false,
        stopping: false,
        error: 'ui.error.agentStopUnconfirmed',
      });
      expect(executor.release).toHaveBeenCalledOnce();
    },
  );
  it('keeps local stopping compatible with older relays and reports that Agent interruption needs an update', async () => {
    const ws = await bootConnected();
    await begin(ws);
    await ask({ type: 'remote-stop' });
    expect(ws.last('agent-turn-end')).not.toHaveProperty('interrupt');
    expect((await state()).error).toBe('ui.error.agentStopUnsupported');
  });
  it('refuses an older Remote before any v2 message can be sent', async () => {
    startRemoteBackground();
    await flush();
    const ws = sockets[0]!;
    ws.open();
    ws.receive({
      type: 'ready',
      capabilities: ['agent-loop-v1', 'browser-instance-v1'],
      endpointId: `abababababab.${storage.remoteBrowserId}`,
    });
    await flush();
    expect((await state()).error).toBe('ui.error.protocolMismatch');
    expect((await ask({ type: 'remote-chat-send', text: 'Hello' })).ok).toBe(false);
    expect(ws.last('agent-request')).toBeUndefined();
  });
  const file = {
    id: 'file-1',
    type: 'file',
    name: 'notes.txt',
    mimeType: 'text/plain',
    bytes: 5,
    data: 'aGVsbG8=',
  };
  it('delivers a requested download from an already authorized Agent task without panel input', async () => {
    const ws = await taskStartSetup(false, false, true);
    expect(await requestStart(ws, { ...startInput, prompt: 'Download sales.csv' })).toMatchObject({
      result: { status: 'started' },
    });
    await respond(ws, ws.last('agent-request')!, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://example.com' } }],
    });
    executor.currentGrant.mockReturnValue({ title: 'Example', url: 'https://example.com' });
    executor.execute.mockResolvedValueOnce({ ran: 'download-file', file } as any);
    await respond(
      ws,
      ws.last('agent-request')!,
      {
        kind: 'actions',
        actions: [{ method: 'download-file', params: { ref: '@12345678-e1', mode: 'link' } }],
      },
      2,
    );
    expect(ws.last('agent-request')!.execution).toMatchObject({
      results: [{ status: 'success', result: { file } }],
    });
  });
  it('binds a local one-time download to the current recipient and discards unacknowledged files on disconnect', async () => {
    const ws = await bootConnected(true, false, true, true);
    expect(await state()).not.toHaveProperty('downloadRecipient');
    expect((await ask({ type: 'remote-chat-send', text: 'export' })).ok).toBe(true);
    const initial = ws.last('agent-request')!;
    await respond(ws, initial, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://example.com' } }],
    });
    executor.currentGrant.mockReturnValue({ title: 'Example', url: 'https://example.com' });
    executor.execute.mockResolvedValueOnce({ ran: 'download-file', file } as any);
    const decision = {
      kind: 'actions',
      actions: [{ method: 'download-file', params: { ref: '@12345678-e1', mode: 'button' } }],
    };
    await respond(ws, ws.last('agent-request')!, decision, 2);
    expect(ws.last('agent-request')!.execution).toMatchObject({
      results: [{ status: 'success', result: { file } }],
    });
    expect(JSON.stringify(storage)).not.toContain(file.data);
    expect(JSON.stringify(broadcasts)).not.toContain(file.data);
    await respond(ws, ws.last('agent-request')!, decision, 3);
    expect(ws.last('agent-request')!.execution).toMatchObject({
      results: [{ status: 'error', error: { code: 'DOWNLOAD_DISABLED' } }],
    });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    ws.serverClose(1006);
    await flush();
    expect((await state()).loopActive).toBe(false);
  });
  it.each(['disabled', 'detached', 'changed'])('withholds a %s task download', async (scenario) => {
    const ws = await bootConnected(scenario !== 'disabled');
    expect((await ask({ type: 'remote-chat-send', text: 'export' })).ok).toBe(true);
    const initial = ws.last('agent-request')!;
    await respond(ws, initial, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://example.com' } }],
    });
    executor.currentGrant.mockReturnValue({ title: 'Example', url: 'https://example.com' });
    executor.execute.mockImplementationOnce(async () => {
      if (scenario === 'detached') executor.controlLossRevision.mockReturnValueOnce(1);
      if (scenario === 'changed') executor.browserPageVersion.mockReturnValueOnce('other');
      return { ran: 'download-file', file };
    });
    await respond(
      ws,
      ws.last('agent-request')!,
      {
        kind: 'actions',
        actions: [{ method: 'download-file', params: { ref: '@12345678-e1', mode: 'link' } }],
      },
      2,
    );
    expect(ws.last('agent-request')!.execution).toMatchObject({
      results: [{ status: 'error', error: { code: 'DOWNLOAD_DISABLED' } }],
    });
    expect(JSON.stringify(ws.frames)).not.toContain(file.data);
    if (scenario === 'disabled') expect(executor.execute).not.toHaveBeenCalled();
  });
  it('does not send a download whose page changed after it was taken (wire-boundary check)', async () => {
    const ws = await bootConnected(true);
    expect((await ask({ type: 'remote-chat-send', text: 'export' })).ok).toBe(true);
    await respond(ws, ws.last('agent-request')!, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://example.com' } }],
    });
    executor.currentGrant.mockReturnValue({ title: 'Example', url: 'https://example.com' });
    const before = ws.frames.filter((f: any) => f.type === 'agent-request').length;
    executor.execute.mockImplementationOnce(async () => {
      // The page moves on after the result was accepted, before the round is sent.
      // First read after the action: the post-dispatch check (still the same
      // page). Next read: the wire-boundary check, after the page moved on.
      let reads = 0;
      executor.browserPageVersion.mockImplementation(() => (++reads >= 2 ? 'other' : 'page-1'));
      return { ran: 'download-file', file } as any;
    });
    await respond(
      ws,
      ws.last('agent-request')!,
      {
        kind: 'actions',
        actions: [{ method: 'download-file', params: { ref: '@12345678-e1', mode: 'link' } }],
      },
      2,
    );
    await flush();
    expect(JSON.stringify(ws.frames)).not.toContain(file.data);
    expect(ws.frames.filter((f: any) => f.type === 'agent-request').length).toBe(before);
  });
  it('refuses binary attachments on an older Remote before writing chat history', async () => {
    const ws = await bootConnected();
    expect(
      await ask({ type: 'remote-chat-send', text: 'Read this file', attachments: [file] }),
    ).toEqual({
      ok: false,
      error: 'ui.error.attachmentsUnsupported',
    });
    expect(ws.last('agent-request')).toBeUndefined();
    expect((await state()).chat).toEqual([]);
    expect((await state()).chatBusy).toBe(false);
  });
  it('sends file data only over the wire and persists metadata for history', async () => {
    const ws = await bootConnected(true);
    expect(
      (await ask({ type: 'remote-chat-send', text: 'Read this file', attachments: [file] })).ok,
    ).toBe(true);
    const request = ws.last('agent-request')!;
    expect(request.message).toHaveProperty('content', [
      { type: 'text', text: 'Read this file' },
      file,
    ]);
    expect(JSON.stringify(request.context)).not.toContain(file.data);
    expect(JSON.stringify(storage.remoteChatLog)).not.toContain(file.data);
    expect((await state()).chat).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attachments: [
            { id: 'file-1', type: 'file', name: 'notes.txt', mimeType: 'text/plain', bytes: 5 },
          ],
        }),
      ]),
    );
    await respond(ws, request, { kind: 'done', text: 'Read' });
  });
  it('sends original image bytes and stores local thumbnails without exposing them to the Agent', async () => {
    const ws = await bootConnected(true);
    const image = {
      ...file,
      id: 'image-1',
      type: 'image',
      name: 'photo.png',
      mimeType: 'image/png',
    };
    const preview = 'data:image/jpeg;base64,/9j/2Q==';
    expect(
      (
        await ask({
          type: 'remote-chat-send',
          text: 'Look at this',
          attachments: [image],
          imagePreviews: { 'image-1': preview },
        })
      ).ok,
    ).toBe(true);
    const request = ws.last('agent-request')!;
    expect(request.message).toHaveProperty('content', [
      { type: 'text', text: 'Look at this' },
      image,
    ]);
    expect(JSON.stringify(request)).not.toContain(preview);
    expect(JSON.stringify(storage.remoteChatLog)).not.toContain(image.data);
    expect(
      ((await state()).chat as ChatEntry[]).find((entry) => entry.role === 'user')
        ?.attachments?.[0],
    ).toMatchObject({ id: 'image-1', preview, name: 'photo.png' });
    await respond(ws, request, { kind: 'done', text: 'Read' });
  });
  it('retains a follow-up preview when the Agent asks for a decision', async () => {
    const ws = await bootConnected();
    const postMessage = vi.fn();
    const onConnect = vi.mocked(chrome.runtime.onConnect.addListener).mock.calls[0]![0];
    onConnect({
      name: PREVIEW_PORT,
      sender: {},
      postMessage,
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
    } as unknown as chrome.runtime.Port);
    executor.currentControl.mockReturnValue({
      sessionId: 'preview-task',
      windowId: 1,
      tabId: 3,
      tabIds: [3],
      phase: 'ready',
    });
    const request = await begin(ws);
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'preview-state',
      preview: expect.objectContaining({ status: 'running', tabId: 3 }),
    });
    const text = 'Which price should I enter?';
    await respond(ws, request, { kind: 'blocked', text });
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'preview-state',
      preview: expect.objectContaining({
        status: 'blocked',
        tabId: 3,
        availability: 'paused',
        canReveal: true,
        canStop: false,
      }),
    });
    expect(ws.last('agent-turn-end')).toMatchObject({ status: 'blocked', text });
    expect((await state()).chat).toContainEqual(
      expect.objectContaining({ role: 'assistant', text }),
    );
    expect(executor.completeTask).toHaveBeenCalledOnce();
  });

  it.each(['done', 'blocked', 'stopped'] as const)(
    'merges a new message in the same task and accepts a fresh task after %s',
    async (status) => {
      const ws = await bootConnected();
      const original = await begin(ws, 'First task');
      expect((await state()).chatBusy).toBe(true);
      expect((await ask({ type: 'remote-chat-send', text: 'Only Chinese videos' })).ok).toBe(true);
      expect(ws.last('agent-request')!.id).toBe(original.id);
      expect(ws.last('agent-turn-end')).toBeUndefined();
      expect(executor.completeTask).not.toHaveBeenCalled();
      expect((storage.remoteChatLog as ChatEntry[]).filter((m) => m.role === 'user')).toHaveLength(
        2,
      );
      await respond(ws, original, { kind: 'done', text: 'Old answer must not finish' });
      const updated = ws.last('agent-request')!;
      expect(updated.taskId).toBe(original.taskId);
      expect(updated).not.toHaveProperty('updates');
      expect(ws.last('agent-input')).toMatchObject({
        taskId: original.taskId,
        message: { content: [{ type: 'text', text: 'Only Chinese videos' }] },
      });
      expect(executor.completeTask).not.toHaveBeenCalled();
      if (status === 'stopped') await ask({ type: 'remote-stop' });
      else
        await respond(
          ws,
          updated,
          { kind: status, text: 'Updated task ended' },
          2,
          ws.last('agent-input')!.id as string,
        );
      expect((await state()).chatBusy).toBe(false);
      const next = await begin(ws, 'Second task');
      expect(next.taskId).not.toBe(original.taskId);
    },
  );

  it('sends the platform hint in hello and shows it in the panel state', async () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
      userAgentData: { brands: [{ brand: 'Google Chrome', version: '142' }] },
    });
    const getPlatformInfo = vi.fn(async () => ({ os: 'mac', arch: 'arm64' }));
    (chrome.runtime as unknown as Record<string, unknown>).getPlatformInfo = getPlatformInfo;
    const ws = await bootConnected();
    expect(getPlatformInfo).toHaveBeenCalled();
    expect(ws.last('hello')!.platform).toEqual({
      os: 'macOS',
      arch: 'arm64',
      browser: 'Chrome',
      browserVersion: '142',
    });
    expect((await state()).platformLabel).toBe('macOS · arm64 · Chrome 142');
  });

  it('omits the platform hint when nothing is known', async () => {
    vi.stubGlobal('navigator', { userAgent: '' });
    const ws = await bootConnected();
    expect(ws.last('hello')).not.toHaveProperty('platform');
    expect((await state()).platformLabel).toBeUndefined();
  });

  it('reports the trimmed Workspace browser name in hello only for a Workspace-owned relay', async () => {
    storage.workspaceConnection = {
      agentMemberId: 'ag1',
      agentName: 'Max',
      browserName: '  Work Laptop ',
      phase: 'connected',
      connectionId: 'c1',
      relayUrl: 'wss://agent.example/browser-remote/ext',
      localKeyId: 'abababababab',
    };
    const ws = await bootConnected();
    expect(ws.last('hello')!.browserName).toBe('Work Laptop');
  });

  it.each([
    [true, 'ready-before-restore'],
    [true, 'restore-before-ready'],
    [false, 'ready-before-restore'],
    [false, 'restore-before-ready'],
  ] as const)(
    'reports the Workspace browser name once when the first hello after a worker restart precedes Workspace restore (workspace=%s, %s)',
    async (workspaceOwned, order) => {
      if (workspaceOwned)
        storage.workspaceConnection = {
          agentMemberId: 'ag1',
          agentName: 'Max',
          browserName: 'Work Laptop',
          phase: 'connected',
          connectionId: 'c1',
          relayUrl: 'wss://agent.example/browser-remote/ext',
          localKeyId: 'abababababab',
        };
      startRemoteBackground();
      // Open the socket as soon as it exists, before boot restores Workspace.
      for (let i = 0; i < 1000 && !sockets[0]; i++) await Promise.resolve();
      const ws = sockets[0]!;
      ws.open();
      expect(ws.last('hello')).not.toHaveProperty('browserName');
      const named = () => ws.frames.filter((f) => f.type === 'browser-name');
      if (order === 'restore-before-ready') {
        await flush();
        // The relay has not acknowledged hello yet: nothing may be sent before ready.
        expect(named()).toEqual([]);
      }
      ws.receive({
        type: 'ready',
        capabilities: ['agent-loop-v1', 'browser-instance-v1', 'agent-message-v2'],
        endpointId: `abababababab.${storage.remoteBrowserId}`,
      });
      await flush();
      if (workspaceOwned)
        expect(named()).toEqual([{ type: 'browser-name', browserName: 'Work Laptop' }]);
      else expect(named()).toEqual([]);
    },
  );

  it('omits the browser name from hello for a manual relay config', async () => {
    const ws = await bootConnected();
    expect(ws.last('hello')).not.toHaveProperty('browserName');
  });

  it('persists a random instance identity and reuses it after reconnect, clearing chat, and worker restart', async () => {
    const ws = await bootConnected();
    expect(ws.last('hello')!.version).toBe(chrome.runtime.getManifest().version);
    const id = storage.remoteBrowserId;
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(ws.last('hello')!.browserId).toBe(id);
    expect((await state()).endpointId).toBe(`abababababab.${id}`);
    await ask({ type: 'remote-chat-clear' });
    await ask({ type: 'remote-set-enabled', enabled: false });
    await ask({ type: 'remote-set-enabled', enabled: true });
    await flush();
    sockets[1]!.open();
    expect(sockets[1]!.last('hello')!.browserId).toBe(id);
    await ask({ type: 'remote-set-enabled', enabled: false });
    storage.remoteConfig = { relayUrl: 'wss://agent.example/ext', key: KEY, enabled: true };
    startRemoteBackground();
    await flush();
    sockets[2]!.open();
    expect(sockets[2]!.last('hello')!.browserId).toBe(id);
    expect(storage.remoteBrowserId).toBe(id);
  });

  it('fresh installations sharing a key get different identities', async () => {
    const ws = await bootConnected();
    const firstId = storage.remoteBrowserId;
    await ask({ type: 'remote-set-enabled', enabled: false });
    storage = { remoteConfig: { relayUrl: 'wss://agent.example/ext', key: KEY, enabled: true } };
    startRemoteBackground();
    await flush();
    sockets[1]!.open();
    expect(sockets[1]!.last('hello')!.browserId).not.toBe(firstId);
    expect(ws.last('hello')!.browserId).toBe(firstId);
  });

  it.each([
    { capabilities: ['agent-loop-v1'] },
    { capabilities: ['agent-loop-v1', 'browser-instance-v1'], endpointId: 'wrong-browser' },
  ])('rejects missing identity support or a mismatched endpoint: %j', async (reply) => {
    startRemoteBackground();
    await flush();
    const ws = sockets[0]!;
    ws.open();
    ws.receive({ type: 'ready', ...reply });
    await flush();
    expect((await state()).connected).toBe(false);
    expect((await state()).error).toBe('ui.error.protocolMismatch');
    expect((await ask({ type: 'remote-chat-send', text: 'Hello' })).ok).toBe(false);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it('does not dial with an ephemeral identity if saving the identity fails', async () => {
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('storage unavailable'));
    startRemoteBackground();
    await flush();
    expect(sockets).toHaveLength(0);
    expect(broadcasts.at(-1)).toMatchObject({
      state: { error: expect.stringContaining('ui.error.initializationFailed') },
    });
  });

  it('a stop during initial DOM capture prevents the pending message from starting a turn', async () => {
    const ws = await bootConnected();
    const tab = { id: 3, windowId: 1, url: 'https://example.com/article', incognito: false };
    vi.mocked(
      chrome.tabs.query as (q: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
    ).mockResolvedValue([tab as chrome.tabs.Tab]);
    chrome.tabs.get = vi.fn(async () => tab) as never;
    chrome.webNavigation = {
      getFrame: vi.fn(async () => ({ documentId: 'doc', url: tab.url })),
    } as never;
    let release!: (value: unknown) => void;
    chrome.scripting = {
      executeScript: vi.fn(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      ),
    } as never;
    chrome.debugger.attach = vi.fn() as never;
    const sending = ask({ type: 'remote-chat-send', text: 'Hello from article' });
    await flush();
    expect(chrome.scripting.executeScript).toHaveBeenCalledOnce();
    expect((await state()).chatBusy).toBe(true);
    expect(await ask({ type: 'remote-chat-send', text: 'Concurrent message' })).toEqual({
      ok: false,
      error: 'ui.error.chatBusy',
    });
    expect(chrome.scripting.executeScript).toHaveBeenCalledOnce();
    await ask({ type: 'remote-stop' });
    release([
      { documentId: 'doc', frameId: 0, result: { url: tab.url, text: 'Article', links: [] } },
    ]);
    await flush();
    expect((await sending).ok).toBe(false);
    expect(ws.last('agent-request')).toBeUndefined();
    expect((await state()).loopActive).toBe(false);
    expect((await state()).chatBusy).toBe(false);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });
  it('authenticates, negotiates and answers ordinary chat without browser actions', async () => {
    const ws = await bootConnected();
    expect(ws.protocols).toEqual([REMOTE_SUBPROTOCOL, `key.${KEY}`]);
    expect(ws.last('hello')!.capabilities).toEqual([
      'agent-task-start-v1',
      'agent-task-current-tab-v1',
      'agent-task-page-v1',
      'agent-task-append-v1',
      'recovery-closed-shadow-v1',
      'recovery-child-frames-v1',
      'diagnostics-detail-share-v1',
      'diagnostics-incident-bundle-v2',
      'recovery-judgment-v1',
      'recovery-frame-selection-v1',
      'agent-loop-v1',
      'diagnostics-v2',
      'browser-instance-v1',
      'agent-message-v2',
      'agent-activity-v1',
      'agent-history-v1',
      'agent-input-v1',
      'task-resume-v1',
    ]);
    const request = await begin(ws, 'Hello');
    expect(ws.last('chat')).toBeUndefined();
    await respond(ws, request, { kind: 'done', text: 'Hello back' });
    expect(executor.execute).not.toHaveBeenCalled();
    expect((await state()).chat).toEqual([
      expect.objectContaining({ role: 'user', loopStatus: 'done' }),
      expect.objectContaining({ role: 'assistant', text: 'Hello back' }),
    ]);
    expect(ws.last('agent-turn-end')).toMatchObject({ taskId: request.taskId, status: 'done' });
    expect((await state()).loopActive).toBe(false);
  });

  it('refuses direct commands and unsolicited chat without executing or storing them', async () => {
    const ws = await bootConnected();
    for (const method of ['open', 'describe', 'step', 'stop']) {
      ws.receive({ type: 'req', id: 2, method, params: { url: 'https://example.com' } });
      await flush();
      expect(ws.last('error')).toMatchObject({ code: 'UNKNOWN_METHOD' });
    }
    ws.receive({ type: 'chat', text: 'Unexpected answer' });
    await flush();
    expect((await state()).chat).toEqual([]);
    expect(executor.execute).not.toHaveBeenCalled();
    expect(executor.createTask).not.toHaveBeenCalled();
  });

  it('requires a successful handshake before sending, with no protocol fallback', async () => {
    startRemoteBackground();
    await flush();
    const ws = sockets[0]!;
    ws.open();
    await flush();
    expect((await ask({ type: 'remote-chat-send', text: 'Hello' })).ok).toBe(false);
    ws.receive({ type: 'ready', capabilities: [] });
    await flush();
    expect(ws.readyState).toBe(3);
    expect((await state()).error).toBe('ui.error.protocolMismatch');
    await vi.advanceTimersByTimeAsync(120000);
    expect(sockets).toHaveLength(1);
    expect(ws.last('chat')).toBeUndefined();
  });

  it('times out a missing handshake and retains a useful error', async () => {
    startRemoteBackground();
    await flush();
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(10001);
    expect((await state()).error).toBe('ui.error.protocolMismatch');
    expect((await state()).connected).toBe(false);
  });

  it('records actions, returns observations, and completes once for an identical decision retry', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    const decision = { kind: 'actions', actions: [{ method: 'click', params: { x: 10, y: 10 } }] };
    await respond(ws, request, decision);
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(ws.last('agent-request')).toMatchObject({ round: 3 });
    await respond(ws, request, decision, 2);
    expect(executor.execute).toHaveBeenCalledTimes(1);
    const next = ws.last('agent-request')!;
    await respond(ws, next, { kind: 'done', text: 'Done' }, 3);
    expect((await state()).task).toBeNull();
    const history = (await state()).chat as ChatEntry[];
    expect(history.find((m) => m.toolRun)?.toolRun).toMatchObject({
      status: 'completed',
      total: 2,
    });
    expect(ws.frames.some((f) => f.type === 'agent-event' && f.phase === 'end')).toBe(true);
    expect(JSON.stringify(storage.remoteChatLog)).not.toContain('fresh state');
  });

  it('keeps heartbeats responsive during an action and stops late continuation', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    let resolve!: (v: { ran: string }) => void;
    executor.execute.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'click', params: { x: 1, y: 2 } }],
    });
    expect(
      (await ask({ type: 'remote-chat-send', text: 'Do not replace running action' })).ok,
    ).toBe(true);
    expect(ws.last('agent-turn-end')).toBeUndefined();
    ws.receive({ type: 'ping', ts: 123 });
    await flush();
    expect(ws.last('pong')).toEqual({ type: 'pong', ts: 123 });
    await ask({ type: 'remote-stop' });
    expect(executor.release).toHaveBeenCalledOnce();
    resolve({ ran: 'click' });
    await flush();
    expect(ws.last('agent-request')!.id).toBe(request.id);
    expect(ws.last('agent-turn-end')).toMatchObject({ status: 'stopped' });
    await respond(ws, request, { kind: 'done', text: 'Too late' }, 2);
    expect(ws.last('error')).toMatchObject({ code: 'DECISION_CONFLICT' });
  });

  it('clearing history cannot be undone by a late action or scheduled write', async () => {
    const ws = await bootConnected();
    const request = await selectPage(ws);
    let resolve!: (v: { ran: string }) => void;
    executor.execute.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    await respond(ws, request, {
      kind: 'actions',
      actions: [{ method: 'click', params: { x: 1, y: 2 } }],
    });
    await ask({ type: 'remote-chat-clear' });
    resolve({ ran: 'click' });
    await vi.advanceTimersByTimeAsync(500);
    expect(storage.remoteChatLog).toEqual([]);
  });

  it('shows correlated delivery failures and ignores stale receipts', async () => {
    const ws = await bootConnected();
    const request = await begin(ws);
    ws.receive({ type: 'agent-status', requestId: 'other', state: 'failed' });
    await flush();
    expect((storage.remoteChatLog as ChatEntry[])[0]!.delivery).toBe('sent');
    ws.receive({ type: 'agent-status', requestId: request.id, state: 'queued' });
    await flush();
    expect((storage.remoteChatLog as ChatEntry[])[0]!.delivery).toBe('queued');
    ws.receive({
      type: 'agent-status',
      requestId: request.id,
      state: 'failed',
      code: 'AGENT_UNAVAILABLE',
    });
    await flush();
    expect((storage.remoteChatLog as ChatEntry[])[0]).toMatchObject({
      delivery: 'failed',
      deliveryError: 'ui.error.agentUnavailable',
    });
  });

  it.each([
    ['AGENT_SESSION_NOT_RUNNING', 'ui.error.agentSessionNotRunning'],
    ['SESSION_GROUP_UNMAPPED', 'ui.error.sessionGroupUnmapped'],
  ])('maps relay delivery code %s to a readable error', async (code, error) => {
    const ws = await bootConnected();
    const request = await begin(ws);
    ws.receive({ type: 'agent-status', requestId: request.id, state: 'failed', code });
    await flush();
    expect((storage.remoteChatLog as ChatEntry[])[0]).toMatchObject({
      delivery: 'failed',
      deliveryError: error,
    });
  });

  it('disconnect ends the turn, reconnect negotiates again, and a replaced connection stays closed', async () => {
    const ws = await bootConnected();
    await begin(ws);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    expect((storage.remoteChatLog as ChatEntry[])[0]!.loopStatus).toBe('interrupted');
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    sockets[1]!.receive({
      type: 'ready',
      capabilities: ['agent-loop-v1', 'browser-instance-v1', 'agent-message-v2'],
      endpointId: `abababababab.${storage.remoteBrowserId}`,
    });
    await flush();
    expect(sockets[1]!.last('agent-request')).toBeUndefined();
    sockets[1]!.serverClose(4001);
    await vi.advanceTimersByTimeAsync(120000);
    expect(sockets).toHaveLength(2);
    expect((await state()).error).toBe('ui.error.connectionTaken');
  });

  it('persists the final answer even when task cleanup fails', async () => {
    const ws = await bootConnected();
    await ask({ type: 'remote-diagnostics-set-enabled', enabled: true });
    const request = await begin(ws);
    executor.completeTask.mockRejectedValueOnce(new Error('detach failed'));
    await respond(ws, request, { kind: 'done', text: 'Result' });
    expect((await state()).error).toBe('ui.error.taskCleanupFailed');
    expect((storage.remoteChatLog as ChatEntry[]).at(-1)!.text).toBe('Result');
    ws.receive({ type: 'req', id: 892, method: 'diagnostics.get', params: {} });
    await flush();
    expect(ws.last('resp')).toMatchObject({
      id: 892,
      result: {
        events: expect.arrayContaining([
          expect.objectContaining({
            event: 'runtime-error',
            reason: 'finalize',
            code: 'EXT_ERROR',
          }),
        ]),
      },
    });
    expect(JSON.stringify(ws.last('resp'))).not.toContain('detach failed');
  });

  it('persists localizable notices but sends readable text to the relay', async () => {
    storage.uiLanguage = 'en';
    const ws = await bootConnected();
    const request = await begin(ws);
    ws.receive({
      type: 'agent-status',
      requestId: request.id,
      state: 'failed',
      code: 'ATTACHMENT_FAILED',
    });
    await flush();
    const saved = (storage.remoteChatLog as ChatEntry[]).at(-1)!;
    expect(saved.notice).toEqual({ kind: 'request-failed', code: 'ATTACHMENT_FAILED' });
    expect(saved.text).toContain('attachment could not be processed');
    expect(saved.text).not.toMatch(/\p{Script=Han}/u);
    expect(ws.last('agent-turn-end')).toMatchObject({ text: saved.text, status: 'interrupted' });
    expect(ws.last('agent-turn-end')).not.toHaveProperty('notice');
  });

  it('returns a translatable error when a task tab is unavailable', async () => {
    await bootConnected();
    executor.revealTask.mockRejectedValueOnce(
      Object.assign(new Error('Raw tab diagnostic'), { code: 'TASK_TAB_UNAVAILABLE' }),
    );
    expect(await ask({ type: 'remote-reveal' })).toEqual({
      ok: false,
      error: 'ui.error.taskTabUnavailable',
    });
  });

  it('does not report completed delivery when final answer persistence fails', async () => {
    const ws = await bootConnected();
    const request = await begin(ws);
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('full'));
    await respond(ws, request, { kind: 'done', text: 'Result' });
    expect(ws.last('agent-turn-end')).toMatchObject({ status: 'interrupted' });
    expect((await state()).error).toBe('ui.error.chatSaveFailed');
  });

  it('kill switch releases the task and saving new settings connects with the new key', async () => {
    const ws = await bootConnected();
    await begin(ws);
    await ask({ type: 'remote-set-enabled', enabled: false });
    expect(ws.readyState).toBe(3);
    expect(executor.release).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120000);
    expect(sockets).toHaveLength(1);
    await ask({ type: 'remote-save', relayUrl: 'wss://other.example/ext', key: 'b'.repeat(64) });
    await ask({ type: 'remote-set-enabled', enabled: true });
    await flush();
    expect(sockets[1]!.protocols[1]).toBe(`key.${'b'.repeat(64)}`);
  });

  it('does not dial without configuration', async () => {
    storage = {};
    startRemoteBackground();
    await flush();
    expect(sockets).toHaveLength(0);
  });
});

it('routes ephemeral Agent activity to the active task without persisting tool events', async () => {
  const ws = await bootConnected();
  expect(ws.last('hello')!.capabilities).toContain('agent-activity-v1');
  const request = await begin(ws);
  const endpointId = `abababababab.${storage.remoteBrowserId}`;
  const frame = {
    type: 'agent-activity',
    endpointId,
    taskId: request.taskId,
    sequence: 1,
    category: 'command',
    detail: 'python3',
  };
  const saved = JSON.stringify(storage.remoteChatLog);
  vi.mocked(chrome.storage.local.set).mockClear();
  ws.receive({ ...frame, endpointId: 'other' });
  ws.receive({ ...frame, taskId: 'other' });
  ws.receive({ ...frame, detail: 'SECRET arbitrary command' });
  await flush();
  expect((await state()).agentActivity).toBeUndefined();
  ws.receive(frame);
  await flush();
  expect((await state()).agentActivity).toMatchObject({
    category: 'command',
    detail: 'python3',
    sequence: 1,
  });
  ws.receive({ ...frame, sequence: 2, category: 'read', detail: undefined });
  ws.receive(frame);
  await flush();
  expect((await state()).agentActivity).toMatchObject({ category: 'read', sequence: 2 });
  expect(chrome.storage.local.set).not.toHaveBeenCalled();
  expect(JSON.stringify(storage.remoteChatLog)).toBe(saved);
  await respond(ws, request, { kind: 'done', text: 'Finished' });
  ws.receive({ ...frame, sequence: 3 });
  await flush();
  expect((await state()).agentActivity).toBeUndefined();
  expect(JSON.stringify(storage.remoteChatLog)).not.toContain('python3');
  const next = await begin(ws, 'Next');
  ws.receive({ ...frame, taskId: next.taskId, sequence: 1 });
  await flush();
  expect((await state()).agentActivity).toBeDefined();
  ws.serverClose(1006);
  await flush();
  expect((await state()).agentActivity).toBeUndefined();
});

it('persists scoped Agent history once, updates tool entries and retains it through completion and reload', async () => {
  const ws = await bootConnected();
  const request = await begin(ws);
  const at = Date.now();
  const frame = {
    type: 'agent-activity',
    endpointId: `abababababab.${storage.remoteBrowserId}`,
    taskId: request.taskId,
    sequence: 1,
    category: 'command',
    events: [
      { id: 'text', kind: 'commentary', at, text: 'I will check the sources.' },
      {
        id: 'cmd',
        kind: 'tool',
        at: at + 1,
        category: 'command',
        tool: 'exec_command',
        detail: 'node',
      },
    ],
  };
  const history = async () => ((await state()).chat as ChatEntry[])[0]!.agentHistory!;
  ws.receive({ ...frame, endpointId: 'wrong' });
  ws.receive({ ...frame, taskId: 'wrong' });
  await flush();
  expect((await history()).events).toHaveLength(0);
  ws.receive(frame);
  ws.receive(frame);
  ws.receive({ ...frame, sequence: 2, events: [{ ...frame.events[1], endedAt: at + 250 }] });
  await vi.advanceTimersByTimeAsync(300);
  expect((await history()).events).toHaveLength(2);
  expect((await history()).events[1]).toMatchObject({ endedAt: at + 250 });
  expect(JSON.stringify(storage.remoteChatLog)).toContain('I will check the sources.');
  await respond(ws, request, { kind: 'done', text: 'Finished' });
  ws.receive({
    ...frame,
    sequence: 3,
    events: [{ id: 'late', kind: 'commentary', at, text: 'Late' }],
  });
  await flush();
  expect((await history()).status).toBe('completed');
  expect((await history()).events).toHaveLength(2);
  startRemoteBackground();
  await flush();
  expect((await history()).status).toBe('completed');
  expect((await history()).events).toHaveLength(2);
});

it('recovers saved Agent progress as interrupted after a background restart', async () => {
  const ws = await bootConnected();
  const request = await begin(ws);
  ws.receive({
    type: 'agent-activity',
    endpointId: `abababababab.${storage.remoteBrowserId}`,
    taskId: request.taskId,
    sequence: 1,
    category: 'processing',
    events: [{ id: 'text', kind: 'commentary', at: Date.now(), text: 'Current progress' }],
  });
  await vi.advanceTimersByTimeAsync(300);
  startRemoteBackground();
  await flush();
  const recovered = ((await state()).chat as ChatEntry[])[0]!.agentHistory!;
  expect(recovered.status).toBe('interrupted');
  expect(recovered.events).toHaveLength(1);
  expect(recovered.endedAt).toBeDefined();
});

it('retains accepted decision progress without log events, but excludes superseded replies and task memory', async () => {
  const ws = await bootConnected();
  const first = await begin(ws);
  const history = async () => ((await state()).chat as ChatEntry[])[0]!.agentHistory!;
  await ask({ type: 'remote-chat-send', text: 'Check the updated source instead' });
  const inputId = ws.last('agent-input')!.id as string;
  await respond(ws, first, {
    kind: 'actions',
    actions: [{ method: 'open', params: { url: 'https://example.com/old' } }],
    summary: 'Superseded progress',
  });
  expect((await history()).events).toEqual([]);
  const current = ws.last('agent-request')!;
  const summary = '已收到新的来源，接下来打开资料页核对数据。';
  const decision = {
    kind: 'actions',
    actions: [{ method: 'open', params: { url: 'https://example.com/updated' } }],
    summary,
    memory: 'Internal continuation notes must not be displayed',
  };
  await respond(ws, current, decision, 2, inputId);
  await respond(ws, current, decision, 3, inputId); // A transport retry must not repeat progress.
  expect((await history()).events).toEqual([
    expect.objectContaining({ kind: 'commentary', text: summary }),
  ]);
  expect(JSON.stringify((await history()).events)).not.toContain(decision.memory);
  await vi.advanceTimersByTimeAsync(300);
  expect((storage.remoteChatLog as ChatEntry[])[0]!.agentHistory).toEqual(await history());

  const next = ws.last('agent-request')!;
  // The Agent may reuse a summary even with a new decision. Keep one copy.
  await respond(
    ws,
    next,
    {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'h1' } }],
      summary,
    },
    4,
    inputId,
  );
  expect((await history()).events).toHaveLength(1);
  const finding = '资料页显示的是本季度数据，我会再核对统计口径。';
  await respond(
    ws,
    ws.last('agent-request')!,
    {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'table' } }],
      summary: finding,
    },
    5,
    inputId,
  );
  expect(
    (await history()).events.map((event) => event.kind === 'commentary' && event.text),
  ).toEqual([summary, finding]);

  await respond(ws, ws.last('agent-request')!, { kind: 'done', text: 'Finished' }, 6, inputId);
  startRemoteBackground();
  await flush();
  expect((await history()).status).toBe('completed');
  expect((await history()).events).toHaveLength(2);
  expect(JSON.stringify(await history())).not.toContain('Superseded progress');
});

describe('OpenMax Workspace mode', () => {
  const workspaceRecord = (relayUrl: string) => ({
    agentMemberId: 'ag1',
    agentName: 'Max',
    browserName: 'Chrome · Mac',
    phase: 'connected',
    connectionId: '22222222-2222-4222-8222-222222222222',
    relayUrl,
    localKeyId: 'abababababab',
  });

  it('clears a Workspace-issued Key on 4004 and offers Reconnect instead of redialing', async () => {
    const relayUrl = (storage.remoteConfig as { relayUrl: string }).relayUrl;
    storage.workspaceConnection = workspaceRecord(relayUrl);
    const ws = await bootConnected();
    expect((await state()).workspace).toMatchObject({ connection: { phase: 'connected' } });
    ws.serverClose(4004);
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((storage.remoteConfig as { key: string }).key).toBe('');
    expect(sockets).toHaveLength(1);
    const view = (await state()).workspace as { connection: { phase: string; error: string } };
    expect(view.connection).toMatchObject({
      phase: 'key-rejected',
      error: 'ui.error.workspaceKeyRevoked',
    });
    expect(JSON.stringify(await state())).not.toContain(KEY);
  });

  it('clears a Workspace-issued Key on 4003 (Key bound to another browser)', async () => {
    const relayUrl = (storage.remoteConfig as { relayUrl: string }).relayUrl;
    storage.workspaceConnection = workspaceRecord(relayUrl);
    const ws = await bootConnected();
    ws.serverClose(4003);
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((storage.remoteConfig as { key: string }).key).toBe('');
    expect(sockets).toHaveLength(1);
    expect((await state()).workspace).toMatchObject({
      connection: { phase: 'key-rejected', error: 'ui.error.workspaceKeyElsewhere' },
    });
  });

  it('workspace-rename is routed to the connector; the view carries the connection id', async () => {
    const relayUrl = (storage.remoteConfig as { relayUrl: string }).relayUrl;
    storage.workspaceConnection = workspaceRecord(relayUrl);
    await bootConnected();
    expect((await state()).workspace).toMatchObject({
      connection: { browserName: 'Chrome · Mac', connectionId: workspaceRecord('').connectionId },
    });
    const blank = await ask({ type: 'workspace-rename', browserName: ' \u0007 ' });
    expect(blank).toMatchObject({ ok: false, error: 'ui.error.workspaceBrowserNameRequired' });
    // Over-long names are rejected by the request schema (the panel input stops at 100).
    expect(
      remoteRequestSchema.safeParse({ type: 'workspace-rename', browserName: 'x'.repeat(101) })
        .success,
    ).toBe(false);
    // An unchanged name succeeds without a Workspace request.
    const same = await ask({ type: 'workspace-rename', browserName: ' Chrome · Mac ' });
    expect(same.ok).toBe(true);
    expect(storage.workspaceConnection).toMatchObject({ browserName: 'Chrome · Mac' });
  });

  it('workspace-set-url only accepts a build-configured environment', async () => {
    vi.stubGlobal(
      '__WORKSPACE_ENVS__',
      JSON.stringify([
        { name: 'A', url: 'https://ws-a.example' },
        { name: 'B', url: 'https://ws-b.example' },
      ]),
    );
    await bootConnected();
    const evil = await ask({ type: 'workspace-set-url', url: 'https://evil.example' });
    expect(evil.ok).toBe(false);
    expect(storage.workspaceUrl).toBeUndefined();
    const ok = await ask({ type: 'workspace-set-url', url: 'https://ws-b.example' });
    expect(ok.ok).toBe(true);
    expect(storage.workspaceUrl).toBe('https://ws-b.example');
  });

  it('leaves a manual connection unchanged on 4003', async () => {
    const ws = await bootConnected();
    ws.serverClose(4003);
    await flush();
    expect((storage.remoteConfig as { key: string }).key).toBe(KEY);
    expect((await state()).workspace).not.toHaveProperty('connection');
  });

  it('saving a manual URL + Key leaves Workspace mode', async () => {
    const relayUrl = (storage.remoteConfig as { relayUrl: string }).relayUrl;
    storage.workspaceConnection = workspaceRecord(relayUrl);
    await bootConnected();
    const saved = await ask({
      type: 'remote-save',
      relayUrl: 'wss://manual.example/ext',
      key: 'c'.repeat(64),
    });
    expect(saved.ok).toBe(true);
    expect(storage.workspaceConnection).toBeUndefined();
  });
});

describe('follow-up replies to an ended task (agent-task-append-v1)', () => {
  const bootAppend = (appendCap = true) =>
    bootConnected(false, false, true, false, false, false, false, appendCap);
  const sideContexts: unknown[] = [];
  beforeEach(() => {
    sideContexts.length = 0;
    (chrome.runtime as any).getContexts = vi.fn(async () => sideContexts);
    (chrome as any).action = {
      ...chrome.action,
      onClicked: { addListener: vi.fn() },
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
    };
  });
  const finishTask = async (ws: Socket, kind: 'done' | 'blocked' = 'done') => {
    const request = await begin(ws, 'Ask a reviewer and report back');
    await respond(ws, request, { kind, text: 'I asked a reviewer; I will report back.' });
    return request.taskId as string;
  };
  let reqId = 500;
  const append = async (ws: Socket, params: Record<string, unknown>) => {
    const id = ++reqId;
    ws.receive({ type: 'req', id, method: 'task.append', params });
    await flush();
    return ws.frames.findLast((frame) => frame.id === id)!;
  };
  const appendId = (n: number) => n.toString(16).padStart(32, '0');
  const chatLog = () => storage.remoteChatLog as ChatEntry[];

  it('persists, publishes and acknowledges the follow-up after the original reply', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const ws = await bootAppend();
    const taskId = await finishTask(ws);
    const frame = await append(ws, {
      taskId,
      appendId: appendId(1),
      text: '  Review done: LGTM.  ',
    });
    expect(frame).toMatchObject({
      type: 'resp',
      result: { taskId, appendId: appendId(1), status: 'appended', count: 1, limit: 20 },
    });
    const log = chatLog();
    const followUp = log.at(-1)!;
    expect(followUp).toMatchObject({
      id: `append:${appendId(1)}`,
      role: 'assistant',
      text: 'Review done: LGTM.',
      followUp: true,
      final: true,
      taskId,
    });
    expect(followUp.unread).toBeUndefined();
    expect(log.at(-2)).toMatchObject({
      role: 'assistant',
      text: 'I asked a reviewer; I will report back.',
    });
    expect(log.find((entry) => entry.id === taskId)!.loopStatus).toBe('done');
    const published = broadcasts.findLast((m: any) => m.type === 'remote-updated') as any;
    expect(published.state.chat.at(-1).text).toBe('Review done: LGTM.');
    // Same follow-up again (a relay retry) is shown once.
    const again = await append(ws, { taskId, appendId: appendId(1), text: 'Review done: LGTM.' });
    expect(again).toMatchObject({ type: 'resp', result: { status: 'existing', count: 1 } });
    expect(chatLog().filter((entry) => entry.followUp)).toHaveLength(1);
    expect(chrome.action.setBadgeText).not.toHaveBeenCalledWith({ text: '1' });
    // The existing reply / end flow is untouched: no new turn or agent request.
    expect(ws.frames.filter((f) => f.type === 'agent-turn-end')).toHaveLength(1);
    expect((await state()).loopActive).toBe(false);
  });

  it('marks a follow-up unread with a badge while the panel is closed; the panel clears it', async () => {
    const ws = await bootAppend();
    const taskId = await finishTask(ws, 'blocked');
    await append(ws, { taskId, appendId: appendId(2), text: 'Here is the result.' });
    expect(chatLog().at(-1)!.unread).toBe(true);
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '1' });
    const read = await ask({ type: 'remote-chat-read' });
    expect(read.ok).toBe(true);
    expect(chatLog().at(-1)!.unread).toBeUndefined();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });

  it('refuses unknown, running, stopped, expired and over-limit tasks with fixed codes', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const ws = await bootAppend();
    expect(await append(ws, { taskId: 'missing', appendId: appendId(3), text: 'x' })).toMatchObject(
      {
        type: 'error',
        code: 'TASK_UNKNOWN',
      },
    );
    const running = await begin(ws, 'Still working');
    expect(
      await append(ws, { taskId: running.taskId, appendId: appendId(4), text: 'x' }),
    ).toMatchObject({ code: 'TASK_ACTIVE' });
    await ask({ type: 'remote-stop' });
    await flush();
    expect(
      await append(ws, { taskId: running.taskId, appendId: appendId(5), text: 'x' }),
    ).toMatchObject({ code: 'TASK_NOT_APPENDABLE' });
    const taskId = await finishTask(ws);
    for (let n = 0; n < 20; n++)
      expect(
        await append(ws, { taskId, appendId: appendId(100 + n), text: `update ${n}` }),
      ).toMatchObject({ type: 'resp', result: { count: n + 1 } });
    expect(await append(ws, { taskId, appendId: appendId(200), text: 'one more' })).toMatchObject({
      code: 'TASK_APPEND_LIMIT',
    });
    expect(await append(ws, { taskId, appendId: 'not-hex', text: 'x' })).toMatchObject({
      code: 'BAD_PARAMS',
    });
    expect(chatLog().filter((entry) => entry.followUp)).toHaveLength(20);
  });

  it('uses the persisted end time: within 24 hours after a worker restart, refused after', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const now = Date.now();
    const task = (id: string, endedAt: number) => ({
      id,
      role: 'user',
      text: 'Earlier task',
      ts: endedAt - 1000,
      delivery: 'sent',
      loopStatus: 'done',
      agentHistory: {
        status: 'completed',
        startedAt: endedAt - 1000,
        endedAt,
        events: [],
        dropped: 0,
      },
    });
    storage.remoteChatLog = [
      task('recent', now - 23 * 60 * 60 * 1000),
      task('old', now - 24 * 60 * 60 * 1000 - 1),
    ];
    const ws = await bootAppend();
    expect(await append(ws, { taskId: 'recent', appendId: appendId(7), text: 'ok' })).toMatchObject(
      {
        type: 'resp',
        result: { status: 'appended' },
      },
    );
    expect(await append(ws, { taskId: 'old', appendId: appendId(8), text: 'late' })).toMatchObject({
      code: 'TASK_TOO_OLD',
    });
  });

  it('a follow-up that cannot be saved is withdrawn and reported as failed', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const ws = await bootAppend();
    const taskId = await finishTask(ws);
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('quota'));
    expect(await append(ws, { taskId, appendId: appendId(9), text: 'x' })).toMatchObject({
      type: 'error',
      code: 'TASK_APPEND_FAILED',
    });
    expect(((await state()).chat as ChatEntry[]).some((entry: any) => entry.followUp)).toBe(false);
    expect(await append(ws, { taskId, appendId: appendId(9), text: 'x' })).toMatchObject({
      type: 'resp',
      result: { status: 'appended', count: 1 },
    });
  });

  it('a retry during a slow save waits for it, then answers "existing" once it is saved', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const ws = await bootAppend();
    const taskId = await finishTask(ws);
    let finishSave!: () => void;
    const set = vi.mocked(chrome.storage.local.set);
    set.mockImplementationOnce(
      (obj: Record<string, unknown>) =>
        new Promise<void>((resolve) => {
          finishSave = () => resolve(void Object.assign(storage, obj));
        }),
    );
    const params = { taskId, appendId: appendId(10), text: 'Slow result' };
    ws.receive({ type: 'req', id: 901, method: 'task.append', params });
    await flush();
    ws.receive({ type: 'req', id: 902, method: 'task.append', params });
    await flush();
    // Neither delivery is acknowledged while the first save is still pending.
    expect(ws.frames.some((frame) => frame.id === 901 || frame.id === 902)).toBe(false);
    finishSave();
    await flush();
    expect(ws.frames.find((frame) => frame.id === 901)).toMatchObject({
      type: 'resp',
      result: { status: 'appended', count: 1 },
    });
    expect(ws.frames.find((frame) => frame.id === 902)).toMatchObject({
      type: 'resp',
      result: { status: 'existing', count: 1 },
    });
    expect(chatLog().filter((entry) => entry.followUp)).toHaveLength(1);
  });

  it('a retry during a save that then fails reports the failure too; a later retry succeeds', async () => {
    sideContexts.push({ contextType: 'SIDE_PANEL' });
    const ws = await bootAppend();
    const taskId = await finishTask(ws);
    let failSave!: () => void;
    vi.mocked(chrome.storage.local.set).mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          failSave = () => reject(new Error('quota'));
        }),
    );
    const params = { taskId, appendId: appendId(11), text: 'Lost result' };
    ws.receive({ type: 'req', id: 911, method: 'task.append', params });
    await flush();
    ws.receive({ type: 'req', id: 912, method: 'task.append', params });
    await flush();
    expect(ws.frames.some((frame) => frame.id === 911 || frame.id === 912)).toBe(false);
    failSave();
    await flush();
    for (const id of [911, 912])
      expect(ws.frames.find((frame) => frame.id === id)).toMatchObject({
        type: 'error',
        code: 'TASK_APPEND_FAILED',
      });
    expect(((await state()).chat as ChatEntry[]).some((entry) => entry.followUp)).toBe(false);
    expect(await append(ws, params)).toMatchObject({
      type: 'resp',
      result: { status: 'appended', count: 1 },
    });
    expect(chatLog().filter((entry) => entry.followUp)).toHaveLength(1);
  });

  it('restores the unread badge for a follow-up that arrived while another task had control', async () => {
    const ws = await bootAppend();
    const taskId = await finishTask(ws);
    const notify = executor.onState.mock.lastCall![0] as () => void;
    executor.currentControl.mockReturnValue({
      sessionId: 'other',
      tabId: 3,
      tabIds: [3],
      phase: 'ready',
    });
    notify();
    await append(ws, { taskId, appendId: appendId(12), text: 'Arrived mid-task.' });
    expect(chatLog().at(-1)!.unread).toBe(true);
    expect(chrome.action.setBadgeText).not.toHaveBeenCalledWith({ text: '1' });
    // The executor clears its own badge on release, then publishes.
    executor.currentControl.mockReturnValue(null);
    await chrome.action.setBadgeText({ text: '' });
    notify();
    await flush();
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: '1' });
  });

  it('refuses when the relay did not negotiate the capability', async () => {
    const ws = await bootAppend(false);
    const taskId = await finishTask(ws);
    expect(await append(ws, { taskId, appendId: appendId(6), text: 'x' })).toMatchObject({
      type: 'error',
      code: 'TASK_APPEND_UNSUPPORTED',
    });
    expect(chatLog().some((entry) => entry.followUp)).toBe(false);
  });
});
