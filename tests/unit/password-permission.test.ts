// Owner-allowed password/key entry (#68): policy gate, injected enforcement,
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

const grant = (p: any, origin: string, extra: Partial<{ otp: boolean; password: boolean }> = {}) =>
  p.grantSiteAccess(
    origin,
    'interactive',
    60,
    'origin',
    extra.otp === true,
    undefined,
    extra.password ?? true,
  );

describe('owner password site gate', () => {
  it('is off by default and only an expiring interactive grant enables it', async () => {
    const p = await policy();
    const url = 'https://accounts.example/login';
    expect(p.sitePasswordAllowed(url)).toBe(false);
    await p.grantSiteAccess('https://accounts.example', 'interactive', 60);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    // OTP delegation does not imply password delegation, or the reverse.
    await grant(p, 'https://accounts.example', { otp: true, password: false });
    expect(p.sitePasswordAllowed(url)).toBe(false);
    for (const args of [
      ['https://accounts.example', 'interactive', null, 'origin'],
      ['https://accounts.example', 'read-only', 60, 'origin'],
      ['https://accounts.example', 'denied', 60, 'origin'],
      ['*.example.com', 'interactive', null, 'domain'],
    ] as const)
      await expect(
        p.grantSiteAccess(args[0], args[1], args[2], args[3], false, undefined, true),
      ).rejects.toThrow('SITE_PASSWORD_REQUIRES_EXPIRING_INTERACTIVE');
    await grant(p, 'https://accounts.example');
    expect(p.sitePasswordAllowed(url)).toBe(true);
    expect(p.siteOtpAllowed(url)).toBe(false);
    expect(p.sitePasswordAllowed('https://other.example/login')).toBe(false);
    expect(p.sitePasswordAllowed('http://accounts.example/login')).toBe(false);
    expect(p.passwordEntrySites()).toEqual(['https://accounts.example']);
    expect(p.otpEntrySites()).toEqual([]);
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({
      action: 'grant-password',
      origin: 'https://accounts.example',
    });
    await grant(p, 'https://accounts.example', { otp: true });
    expect(p.siteOtpAllowed(url)).toBe(true);
    expect(p.sitePasswordAllowed(url)).toBe(true);
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({ action: 'grant-otp-password' });
  });

  it('survives restart, then stops on revoke, replacement, expiry or reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const url = 'https://login.example.com/';
    let p = await policy();
    await grant(p, 'https://login.example.com');
    vi.resetModules();
    p = await policy();
    expect(p.sitePasswordAllowed(url)).toBe(true);
    await p.grantSiteAccess('https://login.example.com', 'interactive', 60);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    await grant(p, 'https://login.example.com');
    await p.revokeSiteAccess(p.siteAccessState().grants[0]!.id);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    await grant(p, 'https://login.example.com');
    vi.advanceTimersByTime(60 * 60_000 + 1);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.passwordEntrySites()).toEqual([]);
    await grant(p, 'https://login.example.com');
    await p.clearSiteAccess();
    expect(p.sitePasswordAllowed(url)).toBe(false);
  });

  it('honors domain and pattern rules', async () => {
    const p = await policy();
    await p.grantSiteAccess('*.example.com', 'interactive', 60, 'domain', false, undefined, true);
    expect(p.sitePasswordAllowed('https://login.example.com/')).toBe(true);
    expect(p.sitePasswordAllowed('https://example.org/')).toBe(false);
    await p.grantSiteAccess(
      '^.*\\.example\\.net$',
      'interactive',
      60,
      'domain-regex',
      false,
      undefined,
      true,
    );
    expect(p.sitePasswordAllowed('https://login.example.net/')).toBe(true);
    expect(p.passwordEntrySites()).toEqual(['*.example.com', '^.*\\.example\\.net$']);
  });

  it('read-only or denied rules and default rules never allow password entry', async () => {
    const p = await policy();
    await grant(p, 'https://accounts.example');
    await p.grantSiteAccess('https://accounts.example', 'read-only', 60);
    expect(p.sitePasswordAllowed('https://accounts.example/')).toBe(false);
    await p.grantSiteAccess('https://accounts.example', 'denied', null);
    expect(p.sitePasswordAllowed('https://accounts.example/')).toBe(false);
    await p.updateDefaultSiteRule('billing', true, 'interactive');
    expect(p.sitePasswordAllowed('https://shop.test/billing')).toBe(false);
  });

  it('rejects tampered stored password flags on permanent or read-only rules', async () => {
    for (const tampered of [
      { origin: 'https://forever.example', mode: 'interactive', expiresAt: null },
      { origin: 'https://forever.example', mode: 'read-only', expiresAt: 'soon' },
      { origin: '*.forever.example', matchType: 'domain', mode: 'read-only', expiresAt: 'soon' },
    ]) {
      vi.resetModules();
      const p = await import('../../utils/site-access');
      const now = Date.now();
      saved = {
        siteAccess: {
          binding: 'recipient-a',
          audit: [],
          grants: [
            {
              id: crypto.randomUUID(),
              ...tampered,
              createdAt: now - 1000,
              expiresAt: tampered.expiresAt === null ? null : now + 60_000,
              allowPassword: true,
            },
          ],
        },
      };
      await p.initializeSiteAccess('recipient-a');
      expect(p.sitePasswordAllowed('https://forever.example/')).toBe(false);
      expect(p.sitePasswordAllowed('https://a.forever.example/')).toBe(false);
    }
  });
});

describe('injected password enforcement', () => {
  const allowed = { password: true };
  it('denies passwords by default and allows them only with the extension policy', () => {
    const field = input('<input type="password" value="">');
    expect(() => domAction.call(field, 'prepare-input', undefined)).toThrow(/Password/);
    expect(() => domAction.call(field, 'prepare-input', undefined, { otp: true })).toThrow(
      /Password/,
    );
    expect(() => domAction.call(field, 'prepare-input', undefined, { password: 'yes' })).toThrow(
      /Password/,
    );
    expect(domAction.call(field, 'inspect', undefined).editable).toBe(false);
    expect(domAction.call(field, 'prepare-input', undefined, allowed)).toMatchObject({
      rect: expect.any(Object),
    });
    expect(domAction.call(field, 'commit-input', true, allowed)).toEqual({ password: true });
  });

  it('keeps OTP fields gated by the OTP option only', () => {
    const field = input('<input autocomplete="one-time-code">');
    expect(() => domAction.call(field, 'prepare-input', undefined, allowed)).toThrow(/OTP/);
  });

  it('still redacts the value and refuses key presses for an allowed password field', () => {
    const field = input('<input type="password" value="hunter22">');
    const state = domAction.call(field, 'inspect', undefined, allowed);
    expect(state).toMatchObject({ value: '[redacted]', sensitive: true, editable: true });
    expect(JSON.stringify(state)).not.toContain('hunter22');
    expect(() => domAction.call(field, 'focus', undefined, allowed)).toThrow(/Password/);
    expect(() => domAction.call(field, 'check-focus', undefined, allowed)).toThrow(/Password/);
  });
});

describe('page actions fill a password only on owner-allowed sites', () => {
  async function setup(url: string) {
    const { PageActions } = await import('../../utils/automation/page-actions');
    const field = input('<input type="password">');
    const frame = { id: 'main', url };
    const send = vi.fn(async (method: string, params: any) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'pw' } };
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
    const denied = await setup('https://accounts.example/login');
    await expect(
      denied.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
    expect(denied.field.value).toBe('');
    expect(secrets.passwordSecrets()).toEqual([]);

    // OTP-only delegation still refuses password fields.
    await grant(p, 'https://accounts.example', { otp: true, password: false });
    const otpOnly = await setup('https://accounts.example/login');
    await expect(
      otpOnly.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });

    await grant(p, 'https://accounts.example');
    const allowed = await setup('https://accounts.example/login');
    await allowed.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' });
    expect(allowed.field.value).toBe('S3cret pass');
    expect(secrets.passwordSecrets()).toEqual(['S3cret pass']);
    expect(secrets.otpSecrets()).toEqual([]);
    await vi.waitFor(() =>
      expect(p.siteAccessState().audit.at(-1)).toMatchObject({
        action: 'password-fill',
        origin: 'https://accounts.example',
        allowed: true,
      }),
    );
    expect(JSON.stringify(p.siteAccessState())).not.toContain('S3cret');
    expect(JSON.stringify(saved)).not.toContain('S3cret');
  });

  it('does not extend another site rule to a password field in a different frame origin', async () => {
    const p = await policy();
    await grant(p, 'https://accounts.example');
    const other = await setup('https://widget.example/login');
    await expect(
      other.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
  });
});

describe('Agent instruction switch for passwords', () => {
  it('keeps the original rule by default and names owner password sites when allowed', async () => {
    const { DEFAULT_SENSITIVE_INPUT_RULE, withSensitiveInputRule } =
      await import('../../utils/otp-instructions');
    expect(withSensitiveInputRule(guide, [], [])).toBe(guide);
    const allowed = withSensitiveInputRule(guide, [], ['https://accounts.example']);
    expect(allowed).not.toContain(DEFAULT_SENSITIVE_INPUT_RULE);
    expect(allowed).toContain('owner allowed Agent password entry');
    expect(allowed).toContain('site rules: https://accounts.example');
    expect(allowed).toContain('One-time codes (OTP) also require user input.');
    expect(allowed).toContain('On SENSITIVE_INPUT or anywhere else, return blocked.');
    const both = withSensitiveInputRule(guide, ['*.example.com'], ['https://accounts.example']);
    expect(both).toContain('site rules: *.example.com');
    expect(both).toContain('site rules: https://accounts.example');
  });
});

describe('password redaction', () => {
  it('redacts remembered passwords from detailed diagnostics and forgets them', async () => {
    vi.useFakeTimers();
    const { rememberPasswordSecret, passwordSecrets, clearPasswordSecrets } =
      await import('../../utils/otp-secrets');
    const { serializeDetail } = await import('../../utils/detailed-diagnostics');
    rememberPasswordSecret(' pa ss word ');
    expect(passwordSecrets()).toEqual([' pa ss word ']);
    expect(serializeDetail(['typed " pa ss word " here'], passwordSecrets()).text).not.toContain(
      'pa ss word',
    );
    for (let i = 0; i < 12; i++) rememberPasswordSecret(`secret-${i}`);
    expect(passwordSecrets()).toHaveLength(8);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(passwordSecrets()).toEqual([]);
    rememberPasswordSecret('another-one');
    clearPasswordSecrets();
    expect(passwordSecrets()).toEqual([]);
  });
});
