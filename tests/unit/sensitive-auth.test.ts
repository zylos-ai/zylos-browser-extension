// In-page sensitive-auth confirmation (#79): state machine, page-action binding,
// irreversible-click gate and the bar itself.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/site-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/site-access')>()),
  assertSiteAction: vi.fn(),
  recordSiteAccess: vi.fn(async () => {}),
  // No site rule: only a one-time confirmation can allow anything here.
  siteOtpAllowed: () => false,
  sitePasswordAllowed: () => false,
}));

const auth = await import('../../utils/sensitive-auth');
const { createSensitiveAuth, irreversibleLabel, sensitiveAuth, REQUEST_TIMEOUT_MS } = auth;
const { PageActions } = await import('../../utils/automation/page-actions');
const bar = await import('../../utils/sensitive-bar');

const page = 'https://accounts.example/login';
const target = (over: Partial<import('../../utils/sensitive-auth').AuthTarget> = {}) => ({
  tabId: 7,
  pageUrl: page,
  frameUrl: page,
  backendNodeId: 42,
  kind: 'otp' as const,
  ...over,
});

function machine() {
  let t = 1_000_000;
  let n = 0;
  const cleared: string[] = [];
  const m = createSensitiveAuth({
    now: () => t,
    random: () => `r${++n}`,
    onChange: (e) => cleared.push(e.reason),
  });
  return { m, cleared, advance: (ms: number) => (t += ms) };
}

describe('sensitive-auth state machine', () => {
  test('allow once is bound to one action and consumed exactly once (no replay)', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target(), targetLabel: 'Code' })!;
    expect(r.mismatch).toBe(false);
    expect(m.allowedOnce(target())).toBe(false);
    expect(m.decide(r.id, r.nonce, 'once', 7)).toMatchObject({ ok: true, decision: 'once' });
    // Replaying the same decision does nothing: the request is gone.
    expect(m.decide(r.id, r.nonce, 'once', 7)).toEqual({ ok: false, reason: 'unknown' });
    expect(m.allowedOnce(target())).toBe(true);
    // OTP and password share one sensitive-auth state on the same element.
    expect(m.allowedOnce(target({ kind: 'password' }))).toBe(true);
    expect(m.consume(target())).toBe(true);
    expect(m.allowedOnce(target())).toBe(false);
    expect(m.consume(target())).toBe(false);
  });

  test('a grant never covers another element, frame, page, tab or the click kind', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    m.decide(r.id, r.nonce, 'once', 7);
    expect(m.allowedOnce(target({ backendNodeId: 43 }))).toBe(false);
    expect(m.allowedOnce(target({ tabId: 8 }))).toBe(false);
    expect(m.allowedOnce(target({ pageUrl: 'https://accounts.example/other' }))).toBe(false);
    expect(m.allowedOnce(target({ frameUrl: 'https://evil.example/' }))).toBe(false);
    expect(m.allowedOnce(target({ kind: 'irreversible' }))).toBe(false);
    // A fragment change is the same document.
    expect(m.allowedOnce(target({ pageUrl: `${page}#step2` }))).toBe(true);
  });

  test('a forged nonce or a decision from another tab is refused', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    expect(m.decide(r.id, 'forged', 'once', 7)).toEqual({ ok: false, reason: 'unknown' });
    expect(m.decide(r.id, r.nonce, 'once', 99)).toEqual({ ok: false, reason: 'wrong-tab' });
    expect(m.allowedOnce(target())).toBe(false);
  });

  test('source/target site mismatch is blocked: allow is refused, only deny works', () => {
    const { m } = machine();
    const cross = target({ frameUrl: 'https://login-evil.example/frame' });
    const r = m.request({ sourceUrl: page, target: cross })!;
    expect(r.mismatch).toBe(true);
    expect(r.sourceOrigin).toBe('https://accounts.example');
    expect(r.targetOrigin).toBe('https://login-evil.example');
    expect(m.decide(r.id, r.nonce, 'once', 7)).toEqual({ ok: false, reason: 'mismatch' });
    expect(m.allowedOnce(cross)).toBe(false);
    const r2 = m.request({ sourceUrl: page, target: cross })!;
    expect(m.decide(r2.id, r2.nonce, 'site', 7)).toEqual({ ok: false, reason: 'mismatch' });
    expect(m.audit().some((e) => e.action === 'blocked' && e.reason === 'site-mismatch')).toBe(
      true,
    );
  });

  test('a pending request times out and the bar is cleared; a grant also expires', () => {
    const { m, cleared, advance } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    advance(REQUEST_TIMEOUT_MS + 1);
    expect(m.decide(r.id, r.nonce, 'once', 7)).toEqual({ ok: false, reason: 'unknown' });
    expect(cleared).toContain('timeout');
    const r2 = m.request({ sourceUrl: page, target: target() })!;
    m.decide(r2.id, r2.nonce, 'once', 7);
    advance(auth.ONCE_GRANT_TTL_MS + 1);
    expect(m.allowedOnce(target())).toBe(false);
  });

  test('navigation, target change or deny invalidate everything for the tab', () => {
    for (const reason of ['navigation', 'target-changed', 'deny']) {
      const { m, cleared } = machine();
      const r = m.request({ sourceUrl: page, target: target() })!;
      m.decide(r.id, r.nonce, 'once', 7);
      const pendingClick = m.request({
        sourceUrl: page,
        target: target({ kind: 'irreversible', backendNodeId: 50 }),
      })!;
      expect(m.invalidateTab(7, reason)).toBe(true);
      expect(cleared).toEqual([reason]);
      expect(m.allowedOnce(target())).toBe(false);
      expect(m.decide(pendingClick.id, pendingClick.nonce, 'once', 7).ok).toBe(false);
    }
  });

  test('deny leaves the action blocked; site scope is refused for irreversible clicks', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    expect(m.decide(r.id, r.nonce, 'deny', 7)).toMatchObject({ ok: true, decision: 'deny' });
    expect(m.allowedOnce(target())).toBe(false);
    const click = target({ kind: 'irreversible' });
    const c = m.request({ sourceUrl: page, target: click })!;
    expect(m.decide(c.id, c.nonce, 'site', 7)).toEqual({ ok: false, reason: 'not-allowed' });
    expect(m.allowedOnce(click)).toBe(false);
  });

  test('site decision is reported for the caller to create the revocable rule', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target({ kind: 'password' }) })!;
    expect(m.decide(r.id, r.nonce, 'site', 7)).toMatchObject({ ok: true, decision: 'site' });
    // Site scope does not create a one-time element grant.
    expect(m.allowedOnce(target({ kind: 'password' }))).toBe(false);
  });

  test('audit records scope only, never values or labels', () => {
    const { m } = machine();
    const r = m.request({
      sourceUrl: page,
      target: target(),
      targetLabel: 'Code 123456',
      summary: 'Code 123456',
    })!;
    m.decide(r.id, r.nonce, 'once', 7);
    m.consume(target());
    const audit = m.audit();
    expect(audit.map((e) => e.action)).toEqual(['request', 'allow-once', 'consume']);
    for (const entry of audit) {
      expect(Object.keys(entry).sort()).toEqual(
        expect.arrayContaining(['action', 'at', 'kind', 'origin']),
      );
      expect(JSON.stringify(entry)).not.toContain('123456');
      expect(entry.origin).toBe('https://accounts.example');
    }
  });

  test('a request without a usable origin is not created (fail-closed)', () => {
    const { m } = machine();
    expect(m.request({ sourceUrl: page, target: target({ frameUrl: 'about:blank' }) })).toBeNull();
  });
});

describe('irreversible click classification', () => {
  test.each([
    [{ tag: 'button', text: 'Register' }, 'Register'],
    [{ tag: 'button', text: ' Place order ' }, 'Place order'],
    [{ tag: 'input', inputType: 'submit', value: '立即支付' }, '立即支付'],
    [{ tag: 'a', role: 'button', text: '提交订单' }, '提交订单'],
    [
      { tag: 'input', inputType: 'checkbox', label: 'I agree to the Terms' },
      'I agree to the Terms',
    ],
    [
      { tag: 'input', inputType: 'checkbox', label: '我已阅读并同意用户协议' },
      '我已阅读并同意用户协议',
    ],
  ])('%o needs confirmation', (state, label) => {
    expect(irreversibleLabel(state)).toBe(label);
  });
  test.each([
    { tag: 'button', text: 'Next' },
    { tag: 'button', text: 'Submit' },
    { tag: 'button', text: 'Search' },
    { tag: 'input', inputType: 'checkbox', label: 'Remember me' },
    { tag: 'div', text: 'Register' },
    null,
  ])('%o is an ordinary click', (state) => {
    expect(irreversibleLabel(state as any)).toBeNull();
  });
});

describe('page actions honor only a bound one-time confirmation', () => {
  const frame = { id: 'main', url: page };
  function setup(handle: (action: string, policy: any) => unknown, node = 42) {
    const seen: { action: string; policy: any }[] = [];
    const mouse = vi.fn();
    const send = vi.fn(async (method: string, params?: Record<string, any>) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame } };
      if (method === 'Runtime.callFunctionOn') {
        const action = params!.arguments[0].value as string;
        const policy = params!.arguments[2].value;
        seen.push({ action, policy });
        return handle(action, policy);
      }
      return { result: { value: null } };
    });
    const actions = new PageActions({
      send,
      refs: new Map(),
      generation: 1,
      mouse,
      preview: vi.fn(),
      check: vi.fn(),
      dragData: vi.fn(),
      tabId: 7,
    });
    vi.spyOn(actions, 'resolve').mockResolvedValue({
      objectId: 'node',
      frame,
      backendNodeId: node,
    } as any);
    vi.spyOn(actions as any, 'assertFocusedInput').mockResolvedValue(undefined);
    vi.spyOn(actions as any, 'assertCurrentFrameAction').mockResolvedValue(undefined);
    vi.spyOn(actions, 'point').mockResolvedValue({ x: 1, y: 1 });
    vi.spyOn(actions, 'assertEnabled').mockResolvedValue(undefined);
    return { actions, seen, mouse };
  }
  // The injected domAction refuses OTP writes unless policy.otp is true.
  const otpField = (action: string, policy: any) => {
    if (['commit-input', 'write-sensitive'].includes(action) && policy.otp !== true)
      return { exceptionDetails: { text: 'OTP fields are handled by the user' } };
    if (action === 'commit-input') return { result: { value: { otp: true } } };
    if (action === 'sensitive') return { result: { value: true } };
    if (action === 'inspect') return { result: { value: { label: 'Verification code' } } };
    return { result: {} };
  };
  const fill = { op: 'fill', ref: '@1a2b3c4d-e1', text: '123456' } as const;

  beforeEach(() => sensitiveAuth.invalidateTab(7, 'test-reset'));
  afterEach(() => sensitiveAuth.invalidateTab(7, 'test-reset'));

  test('refusal carries a value-free binding; once-grant allows exactly one fill', async () => {
    const { actions } = setup(otpField);
    const error = await actions.commitInput(fill).catch((e) => e);
    expect(error.code).toBe('SENSITIVE_INPUT');
    expect(error.confirm).toEqual({
      target: { tabId: 7, pageUrl: page, frameUrl: page, backendNodeId: 42, kind: 'otp' },
      label: 'Verification code',
    });
    expect(JSON.stringify(error.confirm)).not.toContain('123456');
    const r = sensitiveAuth.request({ sourceUrl: page, target: error.confirm.target })!;
    sensitiveAuth.decide(r.id, r.nonce, 'once', 7);
    await expect(actions.commitInput(fill)).resolves.toEqual({ done: true });
    // Consumed: the same fill is refused again.
    await expect(actions.commitInput(fill)).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
  });

  test('a grant for one element does not let another element through and is dropped', async () => {
    const r = sensitiveAuth.request({ sourceUrl: page, target: target() })!;
    sensitiveAuth.decide(r.id, r.nonce, 'once', 7);
    const other = setup(otpField, 99);
    await expect(other.actions.commitInput(fill)).rejects.toMatchObject({
      code: 'SENSITIVE_INPUT',
    });
    // Target change invalidated the original grant too.
    expect(sensitiveAuth.allowedOnce(target())).toBe(false);
  });

  test('irreversible click is refused before any mouse event until confirmed once', async () => {
    const button = (action: string) =>
      action === 'inspect'
        ? { result: { value: { tag: 'button', text: 'Create account' } } }
        : { result: {} };
    const { actions, mouse } = setup(button, 77);
    const error = await actions.click({ ref: '@1a2b3c4d-e1' }).catch((e) => e);
    expect(error.code).toBe('SENSITIVE_INPUT');
    expect(error.confirm.target.kind).toBe('irreversible');
    expect(error.confirm.label).toBe('Create account');
    expect(mouse).not.toHaveBeenCalled();
    const r = sensitiveAuth.request({ sourceUrl: page, target: error.confirm.target })!;
    sensitiveAuth.decide(r.id, r.nonce, 'once', 7);
    await expect(actions.click({ ref: '@1a2b3c4d-e1' })).resolves.toEqual({ done: true });
    expect(mouse).toHaveBeenCalledTimes(2);
    await expect(actions.click({ ref: '@1a2b3c4d-e1' })).rejects.toMatchObject({
      code: 'SENSITIVE_INPUT',
    });
    expect(mouse).toHaveBeenCalledTimes(2);
  });

  test('ordinary clicks are unaffected', async () => {
    const { actions, mouse } = setup((action) =>
      action === 'inspect'
        ? { result: { value: { tag: 'button', text: 'Next' } } }
        : { result: {} },
    );
    await expect(actions.click({ ref: '@1a2b3c4d-e1' })).resolves.toEqual({ done: true });
    expect(mouse).toHaveBeenCalledTimes(2);
  });
});

describe('confirmation bar', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });
  const request = (over: Partial<import('../../utils/sensitive-auth').AuthRequest> = {}) => ({
    id: 'req',
    nonce: 'n',
    sourceOrigin: 'https://accounts.example',
    targetOrigin: 'https://accounts.example',
    target: target(),
    targetLabel: 'Verification code',
    summary: 'Verification code',
    mismatch: false,
    createdAt: 0,
    expiresAt: REQUEST_TIMEOUT_MS,
    ...over,
  });

  test('spec shows source, target, input and a value-free summary in each locale', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const spec = bar.barSpec(request(), locale);
      expect(spec.mode).toBe('credential');
      expect(spec.values).toMatchObject({
        source: 'https://accounts.example',
        target: 'https://accounts.example',
        input: 'Verification code',
      });
      expect(spec.text.once).toBeTruthy();
      expect(spec.text.hint).toMatch(/60/);
      expect(spec.text.question).toMatch(/Zylos/);
    }
    const mismatch = bar.barSpec(
      request({ mismatch: true, targetOrigin: 'https://evil.example' }),
      'zh-CN',
    );
    expect(mismatch.mode).toBe('mismatch');
    expect(mismatch.text.question).toContain('evil.example');
    expect(mismatch.text.question).toContain('已阻断');
    expect(bar.barSpec(request(), 'en', { x: 1, y: 2, width: 3, height: 4 }).anchor).toEqual({
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
    expect(bar.barSpec(request({ target: target({ kind: 'irreversible' }) }), 'en').mode).toBe(
      'irreversible',
    );
  });

  test('renders in a closed shadow root and ignores untrusted (page-synthesized) clicks', () => {
    const sendMessage = vi.fn(async () => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const spec = bar.barSpec(request(), 'en');
    spec.expiresAt = Date.now() + 60_000;
    expect(bar.renderSensitiveBar(spec)).toBe(true);
    const host = document.getElementById('zylos-sensitive-auth-bar')!;
    expect(host).toBeTruthy();
    expect(host.shadowRoot).toBeNull();
    host.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('Verification');
    bar.removeSensitiveBar();
    expect(document.getElementById('zylos-sensitive-auth-bar')).toBeNull();
  });

  test('showSensitiveBar fails closed when the bar cannot render', async () => {
    vi.stubGlobal('chrome', {
      scripting: { executeScript: vi.fn(async () => Promise.reject(new Error('no access'))) },
    });
    expect(await bar.showSensitiveBar(7, bar.barSpec(request(), 'en'))).toBe(false);
    vi.stubGlobal('chrome', { scripting: { executeScript: vi.fn(async () => [{}]) } });
    expect(await bar.showSensitiveBar(7, bar.barSpec(request(), 'en'))).toBe(false);
  });
});
