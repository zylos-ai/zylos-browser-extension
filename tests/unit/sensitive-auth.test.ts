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

  test('source/target site mismatch: blocked by default, never site-wide, explicit once only', () => {
    const { m } = machine();
    const cross = target({ frameUrl: 'https://login-evil.example/frame' });
    const r = m.request({ sourceUrl: page, target: cross })!;
    expect(r.mismatch).toBe(true);
    expect(r.sourceOrigin).toBe('https://accounts.example');
    expect(r.targetOrigin).toBe('https://login-evil.example');
    // Nothing is allowed until the owner explicitly answers.
    expect(m.allowedOnce(cross)).toBe(false);
    expect(m.decide(r.id, r.nonce, 'site', 7)).toEqual({ ok: false, reason: 'mismatch' });
    expect(m.allowedOnce(cross)).toBe(false);
    expect(m.audit().some((e) => e.action === 'blocked' && e.reason === 'site-mismatch')).toBe(
      true,
    );
    // A cross-origin "I agree" button or field can be allowed once, for that element only.
    const r2 = m.request({ sourceUrl: page, target: { ...cross, kind: 'irreversible' } })!;
    expect(m.decide(r2.id, r2.nonce, 'once', 7)).toMatchObject({ ok: true, decision: 'once' });
    expect(m.allowedOnce({ ...cross, kind: 'irreversible' })).toBe(true);
    expect(m.allowedOnce({ ...cross, kind: 'irreversible', backendNodeId: 1 })).toBe(false);
  });

  test('waiters receive the decision, the timeout or the invalidation', async () => {
    const { m, advance } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    expect(m.hasPending(7)).toBe(true);
    const once = m.wait(r.id);
    m.decide(r.id, r.nonce, 'once', 7);
    await expect(once).resolves.toBe('once');
    expect(m.hasPending(7)).toBe(false);

    const r2 = m.request({ sourceUrl: page, target: target() })!;
    const timedOut = m.wait(r2.id);
    advance(REQUEST_TIMEOUT_MS + 1);
    m.sweep();
    await expect(timedOut).resolves.toBe('expired');

    const r3 = m.request({ sourceUrl: page, target: target() })!;
    const refused = m.wait(r3.id);
    m.decide(r3.id, r3.nonce, 'site', 99);
    // A wrong-tab answer is not an answer; still pending.
    expect(m.hasPending(7)).toBe(true);
    m.invalidateTab(7, 'navigation');
    // Navigation is reported as such, so the Agent can take a fresh look.
    await expect(refused).resolves.toBe('navigated');
    await expect(m.wait('missing')).resolves.toBe('invalidated');
  });

  test('a card that left the page settles as page-changed and grants nothing', async () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    const outcome = m.wait(r.id);
    expect(m.cardGone(r.id, 'forged', 7)).toBe(false);
    expect(m.cardGone(r.id, r.nonce, 8)).toBe(false);
    expect(m.hasPending(7)).toBe(true);
    expect(m.cardGone(r.id, r.nonce, 7)).toBe(true);
    await expect(outcome).resolves.toBe('navigated');
    expect(m.allowedOnce(target())).toBe(false);
    expect(m.audit().at(-1)).toMatchObject({ action: 'invalidate', reason: 'card-gone' });
  });

  test('a later denial for an origin drops its live one-time grants', () => {
    const { m } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    m.decide(r.id, r.nonce, 'once', 7);
    expect(m.revokeOrigin('https://other.example')).toBe(false);
    expect(m.allowedOnce(target())).toBe(true);
    expect(m.revokeOrigin('https://accounts.example')).toBe(true);
    expect(m.allowedOnce(target())).toBe(false);
  });

  test('invalidateAll drops every card and unused one-time grant', () => {
    const { m, cleared } = machine();
    const r = m.request({ sourceUrl: page, target: target() })!;
    m.decide(r.id, r.nonce, 'once', 7);
    m.request({ sourceUrl: page, target: target({ tabId: 8 }) });
    m.invalidateAll('task-ended');
    expect(m.allowedOnce(target())).toBe(false);
    expect(m.hasPending(8)).toBe(false);
    expect(cleared).toEqual(['task-ended', 'task-ended']);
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

  test('a key press aimed at a sensitive field is refused without a confirmation', async () => {
    // Focus is where a sensitive field refuses a key press.
    const { actions } = setup((action, policy) =>
      action === 'focus' ? otpField('commit-input', policy) : otpField(action, policy),
    );
    vi.spyOn(actions, 'safeFrames').mockResolvedValue([frame] as any);
    const error = await actions
      .keypress({ op: 'keypress', key: '1', ref: '@1a2b3c4d-e1' } as any)
      .catch((e) => e);
    expect(error.code).toBe('SENSITIVE_INPUT');
    expect(error.confirm).toBeUndefined();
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
      // the site option says it also covers passwords and keys.
      expect(spec.text.hint).toMatch(
        locale === 'en' ? /passwords, keys and codes/ : /密码、密钥和验证码/,
      );
      // the site asking is named in the question itself.
      expect(spec.text.question).toMatch(/Zylos/);
      expect(spec.text.question).toContain('accounts.example');
    }
    const mismatch = bar.barSpec(
      request({ mismatch: true, targetOrigin: 'https://evil.example' }),
      'zh-CN',
    );
    expect(mismatch.mode).toBe('mismatch');
    expect(mismatch.text.question).toContain('evil.example');
    expect(mismatch.text.question).toContain('默认阻断');
    expect(mismatch.text.question).toContain('accounts.example');
    expect(mismatch.text.once).toBe('仍允许一次');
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

  test('fails closed when the browser cannot prove the card is visible', () => {
    vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn() } });
    const spec = bar.barSpec(request(), 'en');
    // jsdom has no popover top layer and no IntersectionObserver v2.
    expect(bar.renderSensitiveBar(spec)).toBe(false);
    expect(document.body.children).toHaveLength(0);
  });

  test('renders in a closed, unlabeled top-layer host and ignores untrusted clicks', () => {
    const sendMessage = vi.fn(async () => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    let report: ((entries: unknown[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: unknown[]) => void) {
          report = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const showPopover = vi.fn();
    (HTMLElement.prototype as any).showPopover = showPopover;
    try {
      const spec = bar.barSpec(request(), 'en');
      spec.expiresAt = Date.now() + 60_000;
      expect(bar.renderSensitiveBar(spec)).toBe(true);
      const host = document.body.lastElementChild as HTMLElement;
      expect(showPopover).toHaveBeenCalled();
      expect(host.id).toBe('');
      // Reachable by screen readers; Agent input is refused separately.
      expect(host.hasAttribute('aria-hidden')).toBe(false);
      expect(host.shadowRoot).toBeNull();
      expect(host.style.cssText).toContain('opacity: 1 !important');
      report?.([{ isVisible: true }]);
      host.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(sendMessage).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain('Verification');
      bar.removeSensitiveBar();
      expect(host.isConnected).toBe(false);
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as any).showPopover;
    }
  });

  test('page-synthesized clicks on the card buttons decide nothing', async () => {
    vi.useFakeTimers();
    const sendMessage = vi.fn(async (_: unknown) => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    let report: ((entries: unknown[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: unknown[]) => void) {
          report = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    (HTMLElement.prototype as any).showPopover = vi.fn();
    // Open the shadow root for the test only, so the buttons can be reached.
    const attach = Element.prototype.attachShadow;
    let shadow: ShadowRoot | undefined;
    Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
      shadow = attach.call(this, { ...init, mode: 'open' });
      return shadow;
    };
    const proto = Element.prototype as any;
    const matches = proto.matches;
    proto.matches = function (this: Element, selector: string) {
      return selector === ':popover-open' ? true : matches.call(this, selector);
    };
    const rects = proto.getClientRects;
    proto.getClientRects = () => [{}];
    try {
      const spec = bar.barSpec(request(), 'en');
      spec.expiresAt = Date.now() + 60_000;
      expect(bar.renderSensitiveBar(spec)).toBe(true);
      report?.([{ isVisible: true }]);
      await vi.advanceTimersByTimeAsync(2000);
      const buttons = [...shadow!.querySelectorAll('button')];
      expect(buttons.map((b) => b.textContent)).toEqual(
        expect.arrayContaining(['Just this once', 'Allow this site', "Don't allow"]),
      );
      for (const button of buttons) {
        button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        button.click();
        button.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 1, clientY: 1 }));
      }
      expect(sendMessage).not.toHaveBeenCalled();
      bar.removeSensitiveBar();
    } finally {
      Element.prototype.attachShadow = attach;
      proto.matches = matches;
      proto.getClientRects = rects;
      delete (HTMLElement.prototype as any).showPopover;
      vi.useRealTimers();
    }
  });

  test('the target field leaving the page ends the request as gone', async () => {
    vi.useFakeTimers();
    const sendMessage = vi.fn(async (_: unknown) => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    (HTMLElement.prototype as any).showPopover = vi.fn();
    const proto = Element.prototype as any;
    const matches = proto.matches;
    const rects = proto.getClientRects;
    const box = proto.getBoundingClientRect;
    proto.matches = function (this: Element, selector: string) {
      return selector === ':popover-open' ? true : matches.call(this, selector);
    };
    proto.getClientRects = () => [{}];
    proto.getBoundingClientRect = () => new DOMRect(10, 10, 200, 30);
    const field = document.createElement('input');
    document.body.append(field);
    (document as any).elementFromPoint = () => field;
    try {
      const spec = bar.barSpec(request(), 'en', { x: 10, y: 10, width: 200, height: 30 });
      spec.expiresAt = Date.now() + 60_000;
      expect(bar.renderSensitiveBar(spec)).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendMessage).not.toHaveBeenCalled();
      // A single-page login removes the field once the owner typed the code.
      field.remove();
      await vi.advanceTimersByTimeAsync(600);
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'req', nonce: 'n', decision: 'gone' }),
      );
    } finally {
      proto.matches = matches;
      proto.getClientRects = rects;
      proto.getBoundingClientRect = box;
      delete (document as any).elementFromPoint;
      delete (HTMLElement.prototype as any).showPopover;
      vi.useRealTimers();
    }
  });

  test('tampering ends the request as a denial; a removed card as gone', async () => {
    const sendMessage = vi.fn(async (_: unknown) => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    (HTMLElement.prototype as any).showPopover = vi.fn();
    try {
      for (const [attack, expected] of [
        [(host: HTMLElement) => host.setAttribute('style', 'opacity:0'), 'deny'],
        [(host: HTMLElement) => host.remove(), 'gone'],
      ] as const) {
        sendMessage.mockClear();
        const spec = bar.barSpec(request(), 'en');
        spec.expiresAt = Date.now() + 60_000;
        expect(bar.renderSensitiveBar(spec)).toBe(true);
        const host = document.body.lastElementChild as HTMLElement;
        // Unrelated page changes do not count.
        document.body.prepend(document.createElement('span'));
        await new Promise((r) => setTimeout(r, 0));
        expect(sendMessage).not.toHaveBeenCalled();
        attack(host);
        await new Promise((r) => setTimeout(r, 0));
        // An attribute change is tampering (deny); removal means the card is gone.
        expect(sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'req',
            nonce: 'n',
            decision: expected,
          }),
        );
        expect(host.isConnected).toBe(false);
        document.body.replaceChildren();
      }
    } finally {
      delete (HTMLElement.prototype as any).showPopover;
    }
  });

  test('a card that vanishes without a parent mutation reports gone within ~500 ms', async () => {
    vi.useFakeTimers();
    const sendMessage = vi.fn(async (_: unknown) => {});
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const proto = Element.prototype as any;
    const matches = proto.matches;
    const rects = proto.getClientRects;
    let rendered = true;
    proto.matches = function (this: Element, selector: string) {
      return selector === ':popover-open' ? true : matches.call(this, selector);
    };
    proto.getClientRects = function () {
      return rendered ? [{}] : [];
    };
    (HTMLElement.prototype as any).showPopover = vi.fn();
    try {
      const cases: [string, () => void][] = [
        // A dialog holding the card closes: still in the DOM, no box any more.
        ['holder hidden', () => (rendered = false)],
        // The page replaces body: the card's parent is not mutated itself.
        [
          'body replaced',
          () =>
            document.documentElement.replaceChild(document.createElement('body'), document.body),
        ],
      ];
      for (const [, vanish] of cases) {
        rendered = true;
        sendMessage.mockClear();
        const spec = bar.barSpec(request(), 'en');
        spec.expiresAt = Date.now() + 60_000;
        expect(bar.renderSensitiveBar(spec)).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(sendMessage).not.toHaveBeenCalled();
        vanish();
        await vi.advanceTimersByTimeAsync(600);
        expect(sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'req', nonce: 'n', decision: 'gone' }),
        );
        bar.removeSensitiveBar();
        document.body.replaceChildren();
      }
    } finally {
      proto.matches = matches;
      proto.getClientRects = rects;
      delete (HTMLElement.prototype as any).showPopover;
      vi.useRealTimers();
    }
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
