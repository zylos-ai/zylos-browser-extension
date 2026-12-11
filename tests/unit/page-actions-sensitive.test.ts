import { beforeEach, expect, test, vi } from 'vitest';

const recordSiteAccess = vi.fn(async (..._args: unknown[]) => {});
vi.mock('../../utils/site-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/site-access')>()),
  assertSiteAction: vi.fn(),
  recordSiteAccess,
  siteOtpAllowed: () => true,
  sitePasswordAllowed: () => true,
}));

const { PageActions } = await import('../../utils/automation/page-actions');
const frame = { id: 'main', url: 'https://accounts.example/login' };

function setup(handle: (action: string) => unknown, beforeInput?: () => void) {
  const actionsSeen: string[] = [];
  const send = vi.fn(async (method: string, params?: Record<string, any>) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame } };
    if (method === 'Runtime.callFunctionOn') {
      const action = params!.arguments[0].value as string;
      actionsSeen.push(action);
      return handle(action);
    }
    return { result: { value: null } };
  });
  const actions = new PageActions({
    send,
    refs: new Map(),
    generation: 1,
    mouse: vi.fn(),
    preview: vi.fn(),
    check: vi.fn(),
    dragData: vi.fn(),
    ...(beforeInput ? { beforeInput } : {}),
  });
  vi.spyOn(actions, 'resolve').mockResolvedValue({ objectId: 'node', frame } as any);
  return { actions, actionsSeen };
}

beforeEach(() => recordSiteAccess.mockClear());

test('a password-fill audit record is written only after the secret was written (#68 R3)', async () => {
  const ok = setup((action) =>
    action === 'commit-input' ? { result: { value: { password: true } } } : { result: {} },
  );
  await ok.actions.commitInput({ op: 'fill', ref: '@1a2b3c4d-e1', text: 'secret' });
  expect(ok.actionsSeen).toContain('write-sensitive');
  expect(recordSiteAccess).toHaveBeenCalledWith(frame.url, 'password-fill', true);

  recordSiteAccess.mockClear();
  const refused = setup((action) => {
    if (action === 'commit-input') return { result: { value: { password: true } } };
    if (action === 'write-sensitive') throw Object.assign(new Error('gate'), { code: 'STOPPED' });
    return { result: {} };
  });
  await expect(
    refused.actions.commitInput({ op: 'fill', ref: '@1a2b3c4d-e1', text: 'secret' }),
  ).rejects.toMatchObject({ code: 'STOPPED' });
  expect(recordSiteAccess.mock.calls.filter(([, action]) => /-fill$/.test(String(action)))).toEqual(
    [],
  );
});

test.each([
  [true, true],
  [false, false],
])(
  'a refusal on the addressed field carries targetField only when the element is sensitive (%s)',
  async (elementSensitive, expected) => {
    const { actions } = setup((action) => {
      if (action === 'commit-input')
        return {
          exceptionDetails: { text: 'Password and OTP fields are handled by the user' },
        };
      if (action === 'sensitive') return { result: { value: elementSensitive } };
      return { result: {} };
    });
    const error = await actions
      .commitInput({ op: 'fill', ref: '@1a2b3c4d-e1', text: 'x' })
      .catch((e) => e);
    expect(error.code).toBe('SENSITIVE_INPUT');
    expect(error.targetField).toBe(expected);
    expect(error.frameUrl).toBe(frame.url);
  },
);

test('a focus-chain refusal (key press while a sensitive field holds focus) has no targetField', async () => {
  const { actions } = setup(() => ({ result: {} }));
  vi.spyOn(actions as any, 'assertFocusedInput').mockResolvedValue(undefined);
  vi.spyOn(actions, 'safeFrames').mockResolvedValue([frame] as any);
  vi.spyOn(actions as any, 'query').mockResolvedValue({ focused: true, sensitive: true });
  const error = await actions.keypress({ op: 'keypress', key: 'Tab' } as any).catch((e) => e);
  expect(error.code).toBe('SENSITIVE_INPUT');
  expect(error.frameUrl).toBe(frame.url);
  expect(error.targetField).toBe(false);
});
