// Owner-allowed one-time-code entry (#54): policy gate, injected enforcement,
// end-to-end fill, Agent instruction switch and diagnostics redaction.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { domAction as source } from '../../utils/automation/injected-functions';
import guide from '../../agent/decision-guide.md?raw';

const domAction = (0, eval)(`(${source})`) as (
  this: Element,
  action: string,
  option?: unknown,
  policy?: unknown,
) => any;

let saved: Record<string, unknown>;
beforeEach(() => {
  vi.resetModules();
  saved = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async () => structuredClone(saved)),
        set: vi.fn(async (value: object) => Object.assign(saved, structuredClone(value))),
      },
    },
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function policy() {
  const p = await import('../../utils/site-access');
  await p.initializeSiteAccess('recipient-a');
  return p;
}
const input = (html: string) => {
  document.body.innerHTML = html;
  const element = document.querySelector('input')!;
  element.scrollIntoView = vi.fn();
  return element;
};

// Stored data from #54: rules that carry the OTP flag themselves. Still honored.
function legacyRule(origin: string, matchType?: 'domain', minutes = 60) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    origin,
    ...(matchType ? { matchType } : {}),
    mode: 'interactive',
    createdAt: now - 1000,
    expiresAt: now + minutes * 60_000,
    allowOtp: true,
  };
}
async function legacyPolicy(...grants: object[]) {
  saved = { siteAccess: { binding: 'recipient-a', audit: [], grants } };
  vi.resetModules();
  return policy();
}

describe('owner OTP site gate', () => {
  it('is off by default and only an interactive rule plus a credential permission enables it', async () => {
    const p = await policy();
    expect(p.siteOtpAllowed('https://accounts.example/verify')).toBe(false);
    // Plain interactive access does not imply OTP entry.
    await p.grantSiteAccess('https://accounts.example', 'interactive', 60);
    expect(p.siteOtpAllowed('https://accounts.example/verify')).toBe(false);
    await p.grantSiteCredential('https://accounts.example', 60);
    expect(p.siteOtpAllowed('https://accounts.example/verify')).toBe(true);
    expect(p.siteOtpAllowed('https://other.example/verify')).toBe(false);
    expect(p.siteOtpAllowed('http://accounts.example/verify')).toBe(false);
    expect(p.otpEntrySites()).toEqual(['https://accounts.example']);
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({
      action: 'grant-credential',
      origin: 'https://accounts.example',
    });
    // New site rules never carry the OTP flag.
    expect(p.siteAccessState().grants[0]).not.toHaveProperty('allowOtp');
  });

  it('a legacy OTP rule survives restart, then stops on revoke, replacement, expiry or reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    let p = await legacyPolicy(legacyRule('*.example.com', 'domain'));
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(true);
    expect(p.otpEntrySites()).toEqual(['*.example.com']);
    // Saving the rule again from the UI replaces it without the legacy flag.
    await p.grantSiteAccess('*.example.com', 'interactive', 60, 'domain');
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(false);
    p = await legacyPolicy(legacyRule('*.example.com', 'domain'));
    await p.revokeSiteAccess(p.siteAccessState().grants[0]!.id);
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(false);
    p = await legacyPolicy(legacyRule('*.example.com', 'domain'));
    vi.advanceTimersByTime(60 * 60_000 + 1);
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(false);
    expect(p.otpEntrySites()).toEqual([]);
    p = await legacyPolicy(legacyRule('*.example.com', 'domain'));
    await p.clearSiteAccess();
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(false);
  });

  it('a later denial for the frame wins and default rules never allow OTP', async () => {
    const p = await legacyPolicy(legacyRule('*.example.com', 'domain'));
    await p.grantSiteAccess('https://evil.example.com', 'denied', 60);
    expect(p.siteOtpAllowed('https://evil.example.com/')).toBe(false);
    await p.updateDefaultSiteRule('billing', true, 'interactive');
    expect(p.siteOtpAllowed('https://shop.test/billing')).toBe(false);
    await p.grantSiteCredential('https://evil.example.com', 60);
    expect(p.siteOtpAllowed('https://evil.example.com/')).toBe(false);
  });

  it('rejects tampered stored OTP flags on non-interactive or permanent rules', async () => {
    const p = await import('../../utils/site-access');
    const now = Date.now();
    saved = {
      siteAccess: {
        binding: 'recipient-a',
        audit: [],
        grants: [
          {
            id: crypto.randomUUID(),
            origin: 'https://forever.example',
            mode: 'interactive',
            createdAt: now - 1000,
            expiresAt: null,
            allowOtp: true,
          },
        ],
      },
    };
    await p.initializeSiteAccess('recipient-a');
    expect(p.siteOtpAllowed('https://forever.example/')).toBe(false);
  });
});

describe('injected OTP enforcement', () => {
  const allowed = { otp: true };
  it('denies OTP by default and allows it only with the extension policy', () => {
    const field = input('<input autocomplete="one-time-code" value="">');
    expect(() => domAction.call(field, 'prepare-input', undefined)).toThrow(
      /OTP fields are handled by the user/,
    );
    expect(() => domAction.call(field, 'prepare-input', undefined, { otp: 'yes' })).toThrow(/OTP/);
    expect(domAction.call(field, 'prepare-input', undefined, allowed)).toMatchObject({
      rect: expect.any(Object),
    });
    expect(domAction.call(field, 'commit-input', true, allowed)).toEqual({ otp: true });
  });

  it('keeps password fields user-only even when OTP entry is allowed', () => {
    for (const html of [
      '<input type="password">',
      '<input type="password" autocomplete="one-time-code">',
      '<input type="password" name="otp">',
    ]) {
      const field = input(html);
      for (const action of ['prepare-input', 'commit-input', 'read-input-state'])
        expect(() => domAction.call(field, action, true, allowed)).toThrow(/Password/);
      expect(domAction.call(field, 'inspect', undefined, allowed).editable).toBe(false);
    }
  });

  it('rechecks the field before writing: a switch to password is refused', () => {
    const field = input('<input autocomplete="one-time-code">');
    domAction.call(field, 'prepare-input', undefined, allowed);
    field.type = 'password';
    expect(() => domAction.call(field, 'commit-input', true, allowed)).toThrow(/Password/);
  });

  it('still redacts the value and refuses key presses for an allowed OTP field', () => {
    const field = input('<input autocomplete="one-time-code" value="123456">');
    const state = domAction.call(field, 'inspect', undefined, allowed);
    expect(state).toMatchObject({ value: '[redacted]', sensitive: true, editable: true });
    expect(domAction.call(field, 'inspect').editable).toBe(false);
    expect(domAction.call(field, 'sensitive', undefined, allowed)).toBe(true);
    expect(() => domAction.call(field, 'focus', undefined, allowed)).toThrow(/OTP/);
    expect(() => domAction.call(field, 'check-focus', undefined, allowed)).toThrow(/OTP/);
  });

  it.each([
    '<input name="otp">',
    '<input id="mfaCode">',
    '<input name="verification_code">',
    '<input aria-label="Enter the one-time passcode">',
    '<input placeholder="短信验证码">',
    '<input type="tel" name="code" maxlength="6">',
    '<input name="code" inputmode="numeric" maxlength="6">',
    '<input name="code" pattern="[0-9]*" maxlength="8">',
    '<input id="cardOtp">',
    '<input name="otp" placeholder="Code sent for your gift card">',
    '<input name="sms_code" aria-label="Country SMS code">',
    '<input name="confirmation_code" inputmode="numeric" maxlength="6">',
    '<input id="smsCaptcha">',
    '<input name="captcha" placeholder="短信验证码">',
    '<input name="sms_captcha">',
    '<input id="mobileCaptcha" placeholder="手机验证码">',
  ])('treats plain OTP-like input %s as a one-time-code field', (html) => {
    const field = input(html);
    expect(domAction.call(field, 'sensitive')).toBe(true);
    expect(() => domAction.call(field, 'prepare-input')).toThrow(/OTP/);
    expect(domAction.call(field, 'prepare-input', undefined, allowed)).toBeTruthy();
  });

  it.each([
    '<input name="promo_code">',
    '<input name="postcode">',
    '<input name="zip_code" inputmode="numeric" maxlength="5">',
    '<input name="code" maxlength="6">',
    '<input name="code" inputmode="numeric" maxlength="12">',
    '<input name="invite-code">',
    '<input name="card_security_code">',
    '<input name="confirmationCode">',
    '<input aria-label="Confirmation code">',
    '<input name="pin_code" inputmode="numeric" maxlength="6">',
    '<input name="captcha" placeholder="验证码">',
    '<input name="search">',
    '<input type="email" name="verification_code">',
  ])('leaves ordinary input %s fillable as before', (html) => {
    const field = input(html);
    expect(domAction.call(field, 'sensitive')).toBe(false);
    expect(domAction.call(field, 'prepare-input')).toBeTruthy();
  });
});

describe('page actions fill an OTP only on owner-allowed sites', () => {
  async function setup(url: string) {
    const { PageActions } = await import('../../utils/automation/page-actions');
    const field = input('<input autocomplete="one-time-code">');
    const frame = { id: 'main', url };
    const send = vi.fn(async (method: string, params: any) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'otp' } };
      if (method === 'Runtime.callFunctionOn') {
        try {
          const [action, option, policy] = params.arguments.map((arg: any) => arg.value);
          return { result: { value: domAction.call(field, action, option, policy) } };
        } catch (error) {
          return { exceptionDetails: { exception: { description: String(error) } } };
        }
      }
      if (method === 'Input.insertText') {
        field.value = params.text;
        return {};
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const actions = new PageActions({
      send,
      refs: new Map([['@12345678-e1', { backendNodeId: 1, generation: 1, frame }]]),
      generation: 1,
      mouse: vi.fn(),
      preview: vi.fn(async () => {}),
      check: vi.fn(),
      dragData: vi.fn(),
    });
    vi.spyOn(actions, 'safeFrames').mockResolvedValue([frame as never]);
    return { actions, field, send };
  }

  it('refuses without the owner rule and fills, redacts and audits with it', async () => {
    const p = await policy();
    const secrets = await import('../../utils/otp-secrets');
    const denied = await setup('https://accounts.example/verify');
    await expect(
      denied.actions.run({ op: 'fill', ref: '@12345678-e1', text: '482913' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
    expect(denied.field.value).toBe('');
    expect(secrets.otpSecrets()).toEqual([]);

    await p.grantSiteCredential('https://accounts.example', 60);
    const allowed = await setup('https://accounts.example/verify');
    await allowed.actions.run({ op: 'fill', ref: '@12345678-e1', text: '482913' });
    expect(allowed.field.value).toBe('482913');
    expect(secrets.otpSecrets()).toEqual(['482913']);
    await vi.waitFor(() =>
      expect(p.siteAccessState().audit.at(-1)).toMatchObject({
        action: 'otp-fill',
        origin: 'https://accounts.example',
        allowed: true,
      }),
    );
    expect(JSON.stringify(p.siteAccessState())).not.toContain('482913');
  });

  it('does not extend another site rule to an OTP field in a different frame origin', async () => {
    const p = await policy();
    await p.grantSiteCredential('https://accounts.example', 60);
    const other = await setup('https://widget.example/otp');
    await expect(
      other.actions.run({ op: 'fill', ref: '@12345678-e1', text: '482913' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
  });
});

describe('Agent instruction switch', () => {
  it('keeps the original rule by default and names owner OTP sites when allowed', async () => {
    const { DEFAULT_SENSITIVE_INPUT_RULE, withSensitiveInputRule } =
      await import('../../utils/otp-instructions');
    expect(guide).toContain(DEFAULT_SENSITIVE_INPUT_RULE);
    // #79 R1-3: even without owner sites, the rule tells the Agent how the in-page
    // card's answer arrives and that only an allowing note permits one retry.
    const none = withSensitiveInputRule(guide, []);
    expect(none).not.toContain(DEFAULT_SENSITIVE_INPUT_RULE);
    expect(none).toContain('Passwords/OTP require user input.');
    expect(none).toContain('retry the refused action once only if an owner-permission note');
    expect(none).toContain('otherwise return blocked.');
    const allowed = withSensitiveInputRule(guide, ['*.example.com', 'https://accounts.example']);
    expect(allowed).not.toContain(DEFAULT_SENSITIVE_INPUT_RULE);
    expect(allowed).toContain('Passwords always require user input; return blocked.');
    expect(allowed).toContain('*.example.com, https://accounts.example');
    expect(allowed).toContain('a code the owner made available to you');
    expect(allowed).toMatch(/Never guess, generate/);
  });

  it('sends the switched rule in operating mode and resends it when owner rules change', async () => {
    const p = await policy();
    await p.grantSiteCredential('https://accounts.example', 60);
    const { BrowserLoop } = await import('../../utils/browser-loop');
    const requests: any[] = [];
    const loop = new BrowserLoop({
      send: vi.fn((request: any) => {
        requests.push(request);
        return true;
      }),
      input: vi.fn(() => true),
      execute: vi.fn(async () => ({
        observation: { text: 'page' },
        results: [],
        failed: false,
        mode: 'operating' as const,
      })),
      finish: vi.fn(async () => {}),
      cancel: vi.fn(),
      progress: vi.fn(),
    });
    loop.start(
      'task-1',
      { role: 'user', content: [{ type: 'text', text: 'Finish sign-up' }] },
      {
        type: 'current-page',
        status: 'overview',
        contextId: '11111111-1111-4111-8111-111111111111',
      },
    );
    const step = {
      kind: 'actions',
      actions: [{ method: 'scroll', params: { direction: 'down' } }],
    };
    loop.accept(requests[0].id, {
      kind: 'actions',
      actions: [{ method: 'open', params: { url: 'https://accounts.example' } }],
    });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].execution.instructions).toContain('site rules: https://accounts.example');
    loop.accept(requests[1].id, step);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2].execution).not.toHaveProperty('instructions');
    await p.revokeSiteCredential(p.siteAccessState().credentials![0]!.id);
    loop.accept(requests[2].id, step);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3].execution.instructions).toContain('Passwords/OTP require user input.');
    expect(requests[3].execution.instructions).not.toContain('site rules:');
    loop.cancel();
  });
});

describe('OTP redaction', () => {
  it('redacts remembered codes and OTP-style pairs from detailed diagnostics', async () => {
    vi.useFakeTimers();
    const { rememberOtpSecret, otpSecrets, clearOtpSecrets } =
      await import('../../utils/otp-secrets');
    const { serializeDetail, redactDetail } = await import('../../utils/detailed-diagnostics');
    rememberOtpSecret(' 482913 ');
    expect(serializeDetail(['typed 482913 into field'], otpSecrets()).text).not.toContain('482913');
    expect(redactDetail('otp=7731 verification_code: 99812 passcode="5521"')).not.toMatch(
      /7731|99812|5521/,
    );
    for (let i = 0; i < 40; i++) rememberOtpSecret(`code-${i}`);
    expect(otpSecrets()).toHaveLength(32);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(otpSecrets()).toEqual([]);
    rememberOtpSecret('112233');
    clearOtpSecrets();
    expect(otpSecrets()).toEqual([]);
  });
});
