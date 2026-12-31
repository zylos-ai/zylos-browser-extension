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

// Credential entry (#68) is a separate permission; it needs an interactive site rule.
const grant = async (p: any, origin: string, minutes = 60) => {
  await p.grantSiteAccess(origin, 'interactive', 60);
  await p.grantSiteCredential(origin, minutes);
};
// Stored data from #54: an interactive rule carrying the OTP flag itself.
async function legacyOtpPolicy(origin: string) {
  const now = Date.now();
  saved = {
    siteAccess: {
      binding: 'recipient-a',
      audit: [],
      grants: [
        {
          id: crypto.randomUUID(),
          origin,
          mode: 'interactive',
          createdAt: now - 1000,
          expiresAt: now + 60 * 60_000,
          allowOtp: true,
        },
      ],
    },
  };
  vi.resetModules();
  return policy();
}

describe('owner password site gate', () => {
  it('is off by default and only an interactive rule plus a credential permission enables it', async () => {
    const p = await policy();
    const url = 'https://accounts.example/login';
    expect(p.sitePasswordAllowed(url)).toBe(false);
    await p.grantSiteAccess('https://accounts.example', 'interactive', 60);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.otpEntrySites()).toEqual([]);
    await p.grantSiteCredential('https://accounts.example', 60);
    expect(p.sitePasswordAllowed(url)).toBe(true);
    expect(p.siteOtpAllowed(url)).toBe(true);
    expect(p.passwordEntrySites()).toEqual(['https://accounts.example']);
    expect(p.otpEntrySites()).toEqual(['https://accounts.example']);
    expect(p.siteAccessState().credentials).toMatchObject([
      { origin: 'https://accounts.example', expiresAt: expect.any(Number) },
    ]);
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({
      action: 'grant-credential',
      origin: 'https://accounts.example',
      allowed: true,
    });
    // The site rule is unchanged by the credential grant.
    expect(p.siteAccessState().grants).toHaveLength(1);
    expect(p.siteAccessState().grants[0]).not.toHaveProperty('allowOtp');
  });

  it('accepts only exact origins and durations up to 30 days or long-term', async () => {
    const p = await policy();
    for (const origin of [
      'https://accounts.example/login',
      '*.example.com',
      'accounts.example',
      'ftp://accounts.example',
    ])
      await expect(p.grantSiteCredential(origin, 60)).rejects.toThrow('SITE_PATTERN_INVALID');
    for (const minutes of [undefined, 0, 4, 30 * 24 * 60 + 1, 1.5, Infinity])
      await expect(
        p.grantSiteCredential('https://accounts.example', minutes as number),
      ).rejects.toThrow();
    await p.grantSiteCredential('https://accounts.example', 30 * 24 * 60);
    expect(p.siteAccessState().credentials).toHaveLength(1);
  });

  it('is exact-origin only: scheme, port and subdomains do not share it', async () => {
    const p = await policy();
    await p.grantSiteAccess('*.example.com', 'interactive', 60, 'domain');
    await p.grantSiteAccess('http://example.com', 'interactive', 60);
    await p.grantSiteCredential('https://example.com', 60);
    expect(p.sitePasswordAllowed('https://example.com/login')).toBe(true);
    expect(p.sitePasswordAllowed('https://example.com:443/login')).toBe(true);
    expect(p.sitePasswordAllowed('http://example.com/login')).toBe(false);
    expect(p.sitePasswordAllowed('https://example.com:8443/login')).toBe(false);
    expect(p.sitePasswordAllowed('https://login.example.com/')).toBe(false);
    expect(p.siteOtpAllowed('https://login.example.com/')).toBe(false);
  });

  it('a credential permission alone never makes a site operable', async () => {
    const p = await policy();
    const url = 'https://accounts.example/login';
    await p.grantSiteCredential('https://accounts.example', 60);
    // Default rule: interactive but no custom rule; credential applies.
    expect(p.sitePasswordAllowed(url)).toBe(true);
    await p.grantSiteAccess('https://accounts.example', 'read-only', 60);
    expect(p.siteAccessMode(url)).toBe('read-only');
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.siteOtpAllowed(url)).toBe(false);
    expect(p.passwordEntrySites()).toEqual([]);
    expect(p.otpEntrySites()).toEqual([]);
    expect(() => p.assertSiteAction(url, 'fill')).toThrow('SITE_READ_ONLY');
    await p.grantSiteAccess('https://accounts.example', 'denied', null);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.siteOtpAllowed(url)).toBe(false);
    // A default denial wins too.
    await p.grantSiteCredential('https://shop.test', 60);
    await p.updateDefaultSiteRule('billing', true, 'denied');
    expect(p.sitePasswordAllowed('https://shop.test/billing')).toBe(false);
    expect(p.sitePasswordAllowed('https://shop.test/home')).toBe(true);
  });

  it('keeps a long-term permission across time and restart until revoked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const url = 'https://login.example.com/';
    let p = await policy();
    await p.grantSiteCredential('https://login.example.com', null);
    expect(p.siteAccessState().credentials).toEqual([
      expect.objectContaining({ origin: 'https://login.example.com', expiresAt: null }),
    ]);
    expect(p.siteCredentialAccess(url)).toMatchObject({ expiresAt: null });
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({
      action: 'grant-credential-long-term',
      allowed: true,
    });
    // Far beyond any expiring permission, and after a reload.
    vi.advanceTimersByTime(400 * 24 * 60 * 60_000);
    vi.resetModules();
    p = await policy();
    expect(p.sitePasswordAllowed(url)).toBe(true);
    expect(p.siteOtpAllowed(url)).toBe(true);
    expect(p.passwordEntrySites()).toEqual(['https://login.example.com']);
    expect(p.otpEntrySites()).toEqual(['https://login.example.com']);
    // Still exact origin only, and only while the site allows actions.
    expect(p.sitePasswordAllowed('https://other.example.com/')).toBe(false);
    await p.grantSiteAccess('https://login.example.com', 'read-only', 60);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.passwordEntrySites()).toEqual([]);
    await p.grantSiteAccess('https://login.example.com', 'interactive', 60);
    expect(p.sitePasswordAllowed(url)).toBe(true);
    // Replacing it with an expiring one replaces, never duplicates.
    await p.grantSiteCredential('https://login.example.com', 60);
    expect(p.siteAccessState().credentials).toHaveLength(1);
    await p.grantSiteCredential('https://login.example.com', null);
    await p.revokeSiteCredential(p.siteAccessState().credentials![0]!.id);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    vi.resetModules();
    p = await policy();
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.siteAccessState().credentials).toEqual([]);
  });

  it('survives restart, then stops on revoke, expiry or reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const url = 'https://login.example.com/';
    let p = await policy();
    await grant(p, 'https://login.example.com', 120);
    vi.resetModules();
    p = await policy();
    expect(p.sitePasswordAllowed(url)).toBe(true);
    // Replacing the site rule does not touch the separate credential permission.
    await p.grantSiteAccess('https://login.example.com', 'interactive', 60);
    expect(p.sitePasswordAllowed(url)).toBe(true);
    await p.revokeSiteCredential(p.siteAccessState().credentials![0]!.id);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.siteAccessState().audit.at(-1)).toMatchObject({
      action: 'revoke-credential',
      allowed: false,
    });
    vi.resetModules();
    p = await policy();
    expect(p.sitePasswordAllowed(url)).toBe(false);
    await p.grantSiteCredential('https://login.example.com', 30);
    vi.advanceTimersByTime(30 * 60_000 + 1);
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.passwordEntrySites()).toEqual([]);
    await p.grantSiteCredential('https://login.example.com', 30);
    await p.clearSiteAccess();
    expect(p.sitePasswordAllowed(url)).toBe(false);
    expect(p.siteAccessState().credentials).toEqual([]);
  });

  it('drops invalid stored credential entries and keeps loading older data without them', async () => {
    const now = Date.now();
    const valid = {
      id: crypto.randomUUID(),
      origin: 'https://ok.example',
      createdAt: now - 1000,
      expiresAt: now + 60_000,
    };
    saved = {
      siteAccess: {
        binding: 'recipient-a',
        audit: [],
        grants: [],
        credentials: [
          valid,
          { ...valid, id: crypto.randomUUID(), origin: 'https://forever.example', expiresAt: null },
          {
            ...valid,
            id: crypto.randomUUID(),
            origin: 'https://never.example',
            expiresAt: undefined,
          },
          { ...valid, id: crypto.randomUUID(), origin: '*.wild.example' },
          {
            ...valid,
            id: crypto.randomUUID(),
            origin: 'https://long.example',
            expiresAt: now + 31 * 24 * 60 * 60_000,
          },
          { ...valid, id: crypto.randomUUID(), origin: 'https://path.example/login' },
          {
            ...valid,
            id: crypto.randomUUID(),
            origin: 'https://future.example',
            createdAt: now + 60_000,
            expiresAt: now + 120_000,
          },
          {
            ...valid,
            id: crypto.randomUUID(),
            origin: 'https://extra.example',
            allowEverything: true,
          },
        ],
      },
    };
    const p = await policy();
    expect(p.siteAccessState().recoveryRequired).toBeUndefined();
    // Long-term (null) entries are valid since the owner decision; missing expiry is not.
    expect(p.siteAccessState().credentials).toEqual([
      valid,
      expect.objectContaining({ origin: 'https://forever.example', expiresAt: null }),
    ]);
    expect(p.sitePasswordAllowed('https://ok.example/')).toBe(true);
    expect(p.sitePasswordAllowed('https://forever.example/')).toBe(true);
    for (const origin of ['never', 'long', 'path', 'future', 'extra'])
      expect(p.sitePasswordAllowed(`https://${origin}.example/`)).toBe(false);
    vi.resetModules();
    saved = { siteAccess: { binding: 'recipient-a', audit: [], grants: [] } };
    const older = await policy();
    expect(older.siteAccessState().recoveryRequired).toBeUndefined();
    expect(older.siteAccessState().credentials).toEqual([]);
  });

  it('domain and pattern rules no longer carry password permission', async () => {
    const p = await policy();
    await p.grantSiteAccess('*.example.com', 'interactive', 60, 'domain');
    expect(p.sitePasswordAllowed('https://login.example.com/')).toBe(false);
    // The old positional flags are gone from the API.
    expect(p.grantSiteAccess.length).toBeLessThanOrEqual(5);
    const now = Date.now();
    saved = {
      siteAccess: {
        binding: 'recipient-a',
        audit: [],
        grants: [
          {
            id: crypto.randomUUID(),
            origin: '*.example.com',
            matchType: 'domain',
            mode: 'interactive',
            createdAt: now - 1000,
            expiresAt: now + 60_000,
            allowPassword: true,
          },
        ],
      },
    };
    vi.resetModules();
    const reloaded = await policy();
    expect(reloaded.sitePasswordAllowed('https://login.example.com/')).toBe(false);
    expect(reloaded.passwordEntrySites()).toEqual([]);
  });

  it('still honors a legacy allowOtp rule for OTP only (#54)', async () => {
    const p = await legacyOtpPolicy('https://accounts.example');
    expect(p.siteOtpAllowed('https://accounts.example/login')).toBe(true);
    expect(p.sitePasswordAllowed('https://accounts.example/login')).toBe(false);
    expect(p.otpEntrySites()).toEqual(['https://accounts.example']);
    expect(p.passwordEntrySites()).toEqual([]);
    expect(p.siteLegacyOtpAccess('https://accounts.example/')).toBe(true);
    // Adding a credential permission keeps both and lists the origin once.
    await p.grantSiteCredential('https://accounts.example', 60);
    expect(p.otpEntrySites()).toEqual(['https://accounts.example']);
    expect(p.sitePasswordAllowed('https://accounts.example/login')).toBe(true);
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

    // An interactive site rule alone still refuses password fields.
    await p.grantSiteAccess('https://accounts.example', 'interactive', 60);
    const ruleOnly = await setup('https://accounts.example/login');
    await expect(
      ruleOnly.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({
      code: 'SENSITIVE_INPUT',
      frameUrl: 'https://accounts.example/login',
    });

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

  it('writes an allowed password into the authorized field even if focus moved to another frame', async () => {
    const p = await policy();
    await grant(p, 'https://accounts.example');
    const run = await setup('https://accounts.example/login');
    // A cross-site iframe that steals focus would receive native text input.
    const stolen = { value: '' };
    run.send.mockImplementation(
      ((original) => async (method: string, params: any) => {
        if (method === 'Input.insertText') {
          stolen.value = params.text;
          return {};
        }
        return original(method, params);
      })(run.send.getMockImplementation()!),
    );
    await run.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' });
    expect(run.field.value).toBe('S3cret pass');
    expect(stolen.value).toBe('');
    expect(run.send.mock.calls.some(([method]) => method === 'Input.insertText')).toBe(false);
  });

  it('does not extend another site rule to a password field in a different frame origin', async () => {
    const p = await policy();
    await grant(p, 'https://accounts.example');
    const other = await setup('https://widget.example/login');
    // The refusal names the refusing frame, which is what the owner would authorize.
    await expect(
      other.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT', frameUrl: 'https://widget.example/login' });
    await p.grantSiteCredential('https://widget.example', 60);
    const embedded = await setup('https://widget.example/login');
    await embedded.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' });
    expect(embedded.field.value).toBe('S3cret pass');
  });

  it('a legacy OTP-only rule still refuses password fields', async () => {
    await legacyOtpPolicy('https://accounts.example');
    const run = await setup('https://accounts.example/login');
    await expect(
      run.actions.run({ op: 'fill', ref: '@12345678-e1', text: 'S3cret pass' }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_INPUT' });
    expect(run.field.value).toBe('');
  });
});

describe('Agent instruction switch for passwords', () => {
  it('keeps the original rule by default and names owner password sites when allowed', async () => {
    const { DEFAULT_SENSITIVE_INPUT_RULE, withSensitiveInputRule } =
      await import('../../utils/otp-instructions');
    expect(withSensitiveInputRule(guide, [], [])).toContain('confirmation card on the page');
    const allowed = withSensitiveInputRule(guide, [], ['https://accounts.example']);
    expect(allowed).not.toContain(DEFAULT_SENSITIVE_INPUT_RULE);
    expect(allowed).toContain('owner allowed Agent password entry');
    expect(allowed).toContain('site rules: https://accounts.example');
    expect(allowed).toContain('One-time codes (OTP) also require user input.');
    expect(allowed).toContain(
      'retry the refused action once only if an owner-permission note there allows it; otherwise return blocked.',
    );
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
    for (let i = 0; i < 40; i++) rememberPasswordSecret(`secret-${i}`);
    expect(passwordSecrets()).toHaveLength(32);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(passwordSecrets()).toEqual([]);
    rememberPasswordSecret('another-one');
    clearPasswordSecrets();
    expect(passwordSecrets()).toEqual([]);
  });
});
