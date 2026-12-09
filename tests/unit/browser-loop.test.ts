// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_FIRST_RESPONSE_TIMEOUT_MS,
  BrowserLoop,
  decisionSchema,
  roundWatchdogMs,
  type AgentRequest,
  type RoundResult,
  type LoopAction,
} from '../../utils/browser-loop';
import { selectionAttachment } from '../../utils/attachments';
import { setWorkerLanguage } from '../../utils/i18n';

function setup() {
  const requests: AgentRequest[] = [];
  const io = {
    send: vi.fn((request: AgentRequest) => {
      requests.push(request);
      return true;
    }),
    input: vi.fn(() => true),
    execute: vi.fn(async (_actions: LoopAction[]): Promise<RoundResult> => ({
      observation: { text: 'new page' },
      results: [],
      failed: false,
      mode: 'operating',
    })),
    finish: vi.fn(async () => {}),
    cancel: vi.fn(),
    progress: vi.fn(),
  };
  const loop = new BrowserLoop(io);
  loop.start(
    'task-1',
    { role: 'user', content: [{ type: 'text', text: 'Search the current page' }] },
    { type: 'current-page', status: 'overview', contextId: '11111111-1111-4111-8111-111111111111' },
  );
  return { requests, io, loop };
}
const action = {
  kind: 'actions',
  actions: [{ method: 'open', params: { url: 'https://example.com' } }],
  memory: 'Need results',
};
const recoveryDescriptor = () => ({
  recoveryId: '22222222-2222-4222-8222-222222222222',
  expiresAt: Date.now() + 120000,
  reason: 'target_closed' as const,
  cause: 'unknown' as const,
});
it('advertises the iframe and requested-operation entry paths before control tools are available', () => {
  const { loop, requests } = setup();
  const { instructions, tools } = requests[0]!.execution;
  expect(tools?.map((tool) => (tool as { name: string }).name)).toEqual([
    'read-page',
    'use-current-tab',
    'open',
    'tabs',
    'switch-tab',
    'close-tab',
  ]);
  expect(instructions).toContain('use-current-tab, then frames and find(selector, frameId)');
  expect(instructions).toContain('Do not stop at manual instructions');
  expect(instructions).toContain('limited=false, nextOffset=null');
  expect(instructions).toMatch(
    /zero detectedFrameCount does not prove\s+complete page coverage or that no iframe exists/,
  );
  expect(instructions).toContain('A denied read does not authorize');
  loop.cancel();
});
it('recovery exposes only one recovery tool and rejects normal or mismatched actions', () => {
  const { loop, requests } = setup();
  const old = requests[0]!.id;
  const recovery = recoveryDescriptor();
  loop.suspendRecovery(recovery, [{ method: 'fill', outcome: 'uncertain' }]);
  const next = requests.at(-1)!;
  expect(next.execution.mode).toBe('recovery');
  expect(next.execution.recovery).toEqual(recovery);
  expect(JSON.stringify(next.execution.tools)).not.toContain('"selectedCandidateIds"');
  expect(next.execution.tools).toHaveLength(1);
  expect(JSON.stringify(next.execution.tools)).toContain('recover-control');
  expect(() => loop.accept(old, action)).toThrow('no longer active');
  expect(() => loop.accept(next.id, action)).toThrow('Only the current single recovery');
  expect(() =>
    loop.accept(next.id, {
      kind: 'actions',
      actions: [
        {
          method: 'recover-control',
          params: { recoveryId: '33333333-3333-4333-8333-333333333333' },
        },
      ],
    }),
  ).toThrow('Only the current single recovery');
  loop.cancel();
});

it('negotiated inspection keeps recovery suspended and preserves its deadline and attempt budget', async () => {
  const { loop, requests, io } = setup();
  const recovery = { ...recoveryDescriptor(), frameSelection: true as const };
  const inspection = {
    candidates: [
      { id: crypto.randomUUID(), extensionOrigin: `chrome-extension://${'b'.repeat(32)}` },
    ],
    truncated: false,
    coverage: 'root-document-open-shadow' as const,
  };
  loop.suspendRecovery(recovery);
  expect(requests.at(-1)!.execution.tools?.map((tool) => (tool as { name: string }).name)).toEqual([
    'inspect-recovery-frames',
    'recover-control',
  ]);
  io.execute.mockResolvedValueOnce({
    mode: 'recovery',
    recovery: { ...recovery, inspection },
    observation: { inspection },
    failed: false,
    results: [],
  });
  loop.accept(requests.at(-1)!.id, {
    kind: 'actions',
    actions: [{ method: 'inspect-recovery-frames', params: { recoveryId: recovery.recoveryId } }],
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(loop.recovering).toBe(true);
  expect(requests.at(-1)!.execution.recovery).toEqual({ ...recovery, inspection });
  loop.accept(requests.at(-1)!.id, {
    kind: 'actions',
    actions: [
      {
        method: 'recover-control',
        params: {
          recoveryId: recovery.recoveryId,
          selectedCandidateIds: [inspection.candidates[0]!.id],
        },
      },
    ],
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(loop.recovering).toBe(false);
  expect(loop.controlRecoveryAllowed).toBe(true);
  loop.cancel();
});

it('selected removal failure reports possible side effects and no rollback', async () => {
  const { loop, requests, io } = setup();
  const recovery = { ...recoveryDescriptor(), frameSelection: true as const };
  loop.suspendRecovery(recovery);
  io.execute.mockRejectedValueOnce(new Error('attach failed'));
  loop.accept(requests.at(-1)!.id, {
    kind: 'actions',
    actions: [
      {
        method: 'recover-control',
        params: { recoveryId: recovery.recoveryId, selectedCandidateIds: [crypto.randomUUID()] },
      },
    ],
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(io.finish).toHaveBeenCalledWith(
    expect.any(String),
    'interrupted',
    'task-1',
    { kind: 'recovery-removal-interrupted' },
    expect.objectContaining({ recoveryRemoval: { requested: 1, outcome: 'unknown' } }),
  );
});
it('automatic removal uncertainty stays in results and terminal receipt, not recovery wire descriptor', () => {
  const { loop, requests, io } = setup();
  const descriptor = recoveryDescriptor();
  const removalReceipt = { requested: 1, outcome: 'unknown' as const };
  loop.suspendRecovery({ ...descriptor, removalReceipt }, [
    { method: 'fill', outcome: 'uncertain' },
  ]);
  expect(requests.at(-1)!.execution.recovery).toEqual(descriptor);
  expect(requests.at(-1)!.execution.results).toContainEqual({
    method: 'recover-control',
    status: 'uncertain',
    removal: removalReceipt,
    replayed: false,
  });
  loop.endRecovery('failed');
  expect(io.finish).toHaveBeenCalledWith(
    expect.any(String),
    'interrupted',
    'task-1',
    { kind: 'recovery-removal-interrupted' },
    expect.objectContaining({ recoveryRemoval: removalReceipt }),
  );
});
it('successful recovery preserves old uncertain receipts and never replays the original action', async () => {
  const { loop, requests, io } = setup();
  const recovery = recoveryDescriptor();
  loop.suspendRecovery(recovery, [
    { method: 'fill', outcome: 'uncertain' },
    { method: 'click', outcome: 'not-executed' },
  ]);
  const request = requests.at(-1)!;
  loop.accept(request.id, {
    kind: 'actions',
    actions: [{ method: 'recover-control', params: { recoveryId: recovery.recoveryId } }],
  });
  expect(loop.controlRecoveryAllowed).toBe(true); // The in-flight attempt remains authorized.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(io.execute).toHaveBeenCalledTimes(1);
  expect(io.execute.mock.calls[0]![0][0]!.method).toBe('recover-control');
  expect(requests.at(-1)!.execution.mode).toBe('operating');
  expect(requests.at(-1)!.execution.results).toContainEqual({
    method: 'fill',
    outcome: 'uncertain',
  });
  expect(loop.recovering).toBe(false);
  expect(loop.controlRecoveryAllowed).toBe(true);
  loop.accept(requests.at(-1)!.id, {
    kind: 'actions',
    actions: [
      { method: 'use-current-tab', params: { contextId: '11111111-1111-4111-8111-111111111111' } },
    ],
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(loop.controlRecoveryAllowed).toBe(true);
  loop.cancel();
  loop.start(
    'new-task',
    { role: 'user', content: [{ type: 'text', text: 'New task' }] },
    { type: 'current-page', status: 'unavailable' },
  );
  expect(loop.controlRecoveryAllowed).toBe(true);
  loop.cancel();
});
it('bounds independent recoveries across scope changes and transport resends', async () => {
  const { loop, requests, io } = setup();
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    for (let i = 0; i < 3; i++) {
      const recovery = { ...recoveryDescriptor(), recoveryId: crypto.randomUUID() };
      loop.suspendRecovery(recovery);
      const request = requests.at(-1)!;
      const decision = {
        kind: 'actions' as const,
        actions: [{ method: 'recover-control', params: { recoveryId: recovery.recoveryId } }],
      };
      loop.accept(request.id, decision);
      expect(loop.accept(request.id, decision).replayed).toBe(true);
      for (let j = 0; j < 10; j++) await Promise.resolve();
      if (i === 1) {
        expect(loop.controlRecoveryAllowed).toBe(false);
        now += 29999;
        expect(loop.controlRecoveryAllowed).toBe(false);
        now += 1;
        expect(loop.controlRecoveryAllowed).toBe(true);
      }
    }
    expect(io.execute).toHaveBeenCalledTimes(3);
    now += 30000;
    expect(loop.controlRecoveryAllowed).toBe(false);
    // An attempted new suspension cannot bypass the task budget at decision time.
    const extra = { ...recoveryDescriptor(), recoveryId: crypto.randomUUID() };
    loop.suspendRecovery(extra);
    expect(() =>
      loop.accept(requests.at(-1)!.id, {
        kind: 'actions',
        actions: [{ method: 'recover-control', params: { recoveryId: extra.recoveryId } }],
      }),
    ).toThrow('Only the current single recovery');
    expect(io.execute).toHaveBeenCalledTimes(3);
  } finally {
    loop.cancel();
    clock.mockRestore();
  }
});
it('idle Agent recovery judgment expires without another input or action', async () => {
  vi.useFakeTimers();
  const { loop, requests, io } = setup();
  const recovery = recoveryDescriptor();
  loop.suspendRecovery(recovery);
  const pending = requests.at(-1)!.id;
  await vi.advanceTimersByTimeAsync(120000);
  expect(io.finish).toHaveBeenCalledTimes(1);
  expect(io.finish).toHaveBeenCalledWith(
    expect.any(String),
    'interrupted',
    'task-1',
    { kind: 'interrupted' },
    expect.objectContaining({ reason: 'CONTROL_LOST', recoveryOutcome: 'expired' }),
  );
  expect(loop.active).toBe(false);
  expect(() => loop.accept(pending, { kind: 'done', text: 'late' })).toThrow('no longer active');
  expect(io.execute).not.toHaveBeenCalled();
});
it('an expired decision terminalizes even before the timer callback runs', async () => {
  vi.useFakeTimers();
  const { loop, requests, io } = setup();
  const recovery = recoveryDescriptor();
  loop.suspendRecovery(recovery);
  vi.setSystemTime(recovery.expiresAt + 1);
  expect(
    loop.accept(requests.at(-1)!.id, {
      kind: 'actions',
      actions: [{ method: 'recover-control', params: { recoveryId: recovery.recoveryId } }],
    }),
  ).toEqual({ accepted: true, replayed: false });
  await Promise.resolve();
  expect(io.finish).toHaveBeenCalledTimes(1);
  expect(io.execute).not.toHaveBeenCalled();
  expect(io.finish).toHaveBeenCalledWith(
    expect.any(String),
    'interrupted',
    'task-1',
    { kind: 'interrupted' },
    expect.objectContaining({ recoveryOutcome: 'expired' }),
  );
});
beforeEach(() => setWorkerLanguage('en'));
afterEach(() => {
  vi.useRealTimers();
  setWorkerLanguage('auto');
});
describe('extension-owned loop', () => {
  it('sends more than eight owner messages immediately without a pending-input buffer', () => {
    const { loop, io, requests } = setup();
    for (let i = 1; i <= 12; i++)
      loop.steer(
        `u${i}`,
        { role: 'user', content: [{ type: 'text', text: `requirement ${i}` }] },
        { type: 'current-page', status: 'unavailable' },
      );
    expect(io.input).toHaveBeenCalledTimes(12);
    expect(io.input).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 12 }));
    expect(requests).toHaveLength(1);
    loop.cancel();
  });
  it('retains the previous goal when the new input cannot be sent', async () => {
    const { loop, io, requests } = setup();
    io.input.mockReturnValueOnce(false);
    expect(() =>
      loop.steer(
        'u1',
        { role: 'user', content: [{ type: 'text', text: 'More' }] },
        { type: 'current-page', status: 'unavailable' },
      ),
    ).toThrow('ui.error.sendFailed');
    expect(loop.inputId).toBe('task-1');
    loop.accept(requests[0]!.id, { kind: 'done', text: 'Original answer' });
    await vi.waitFor(() => expect(io.finish).toHaveBeenCalled());
  });
  it('accepts a decision that already acknowledges the latest C4 input without an extra round', async () => {
    const { loop, io, requests } = setup();
    loop.steer(
      'u1',
      { role: 'user', content: [{ type: 'text', text: 'Just chat' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    loop.accept(requests[0]!.id, { kind: 'done', text: 'New answer' }, 'u1');
    await vi.waitFor(() => expect(io.finish).toHaveBeenCalledWith('New answer', 'done', 'task-1'));
    expect(requests).toHaveLength(1);
    expect(io.execute).not.toHaveBeenCalled();
  });
  it('requires the latest C4 input acknowledgement for both actions and final replies', async () => {
    const { loop, requests, io } = setup();
    loop.steer(
      'u1',
      { role: 'user', content: [{ type: 'text', text: 'More' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    loop.accept(requests[0]!.id, action);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    for (const kind of ['done', 'blocked'])
      expect(() => loop.accept(requests[1]!.id, { kind, text: 'Old answer' }, 'wrong')).toThrow(
        'New owner input',
      );
    expect(io.finish).not.toHaveBeenCalled();
    loop.steer(
      'u2',
      { role: 'user', content: [{ type: 'text', text: 'Latest' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    loop.accept(requests[1]!.id, action, 'u1');
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(io.execute).not.toHaveBeenCalled();
    loop.accept(requests[2]!.id, action, 'u2');
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    loop.cancel();
  });
  it.each(['actions', 'done', 'blocked'])(
    'sends inputs immediately and supersedes an outdated %s decision',
    async (kind) => {
      const { loop, requests, io } = setup();
      const page = {
        type: 'current-page' as const,
        status: 'overview' as const,
        contextId: 'other-tab',
        tabId: 8,
      };
      loop.steer(
        'update-1',
        { role: 'user', content: [{ type: 'text', text: 'Chinese videos only' }] },
        page,
      );
      loop.steer(
        'update-2',
        { role: 'user', content: [{ type: 'text', text: 'Under ten minutes' }] },
        page,
      );
      expect(io.input).toHaveBeenCalledTimes(2);
      expect(requests).toHaveLength(1);
      expect(io.input).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'update-2', taskId: 'task-1', sequence: 2 }),
      );
      const decision = kind === 'actions' ? action : { kind, text: 'Old answer' };
      const id = requests[0]!.id;
      loop.accept(id, decision);
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(io.execute).not.toHaveBeenCalled();
      expect(io.finish).not.toHaveBeenCalled();
      expect(requests[1]).toMatchObject({
        taskId: 'task-1',
        round: 2,
        message: { id: 'task-1' },
        execution: { mode: 'reading', results: [{ method: 'steering' }] },
      });
      expect(loop.accept(id, decision).replayed).toBe(true);
      expect(requests).toHaveLength(2);
      expect(requests[1]).not.toHaveProperty('updates');
      expect(() => loop.accept(requests[1]!.id, action)).toThrow('New owner input');
      loop.accept(requests[1]!.id, action, 'update-2');
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(io.execute).toHaveBeenCalledTimes(1);
      expect(requests[2]).not.toHaveProperty('updates');
      loop.cancel();
    },
  );
  it('delivers input while an action is in flight without repeating it in browser results', async () => {
    const { loop, requests, io } = setup();
    let resolve!: (result: RoundResult) => void;
    io.execute.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    loop.accept(requests[0]!.id, action);
    loop.steer(
      'update-1',
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Use this file' },
          {
            type: 'file',
            id: 'f',
            name: 'notes.txt',
            mimeType: 'text/plain',
            bytes: 2,
            data: 'aGk=',
          },
        ],
      },
      { type: 'current-page', status: 'overview', contextId: 'second', tabId: 9 },
    );
    expect(requests).toHaveLength(1);
    expect(io.input).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'update-1',
        taskId: 'task-1',
        sequence: 1,
        message: expect.objectContaining({
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'file', data: 'aGk=' }),
          ]),
        }),
        context: { pages: [expect.objectContaining({ tabId: 9 })] },
      }),
    );
    expect(
      (io.execute.mock.calls[0] as unknown as [unknown, unknown, unknown, () => boolean])[3](),
    ).toBe(true);
    resolve({
      mode: 'operating',
      failed: false,
      observation: { page: { text: 'fresh page' }, target: { id: 3 } },
      results: [{ method: 'open', status: 'success' }],
    });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toMatchObject({
      taskId: 'task-1',
      execution: {
        observation: { target: { id: 3 } },
        results: [{ method: 'open', status: 'success' }],
      },
    });
    expect(requests[1]).not.toHaveProperty('updates');
    expect(() => loop.accept(requests[1]!.id, action)).toThrow('New owner input');
    expect(io.cancel).not.toHaveBeenCalled();
    loop.cancel();
  });
  it('clears pending updates on stop instead of replaying them into a new task', () => {
    const { loop, requests, io } = setup();
    loop.steer(
      'update-1',
      { role: 'user', content: [{ type: 'text', text: 'More' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    loop.cancel();
    expect(() => loop.accept(requests[0]!.id, action)).toThrow('no longer active');
    expect(io.execute).not.toHaveBeenCalled();
    loop.start(
      'task-2',
      { role: 'user', content: [{ type: 'text', text: 'New task' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    expect(requests[1]).not.toHaveProperty('updates');
    loop.cancel();
  });
  it('sends owner attachments once, outside page observations, and retains the original task after actions', async () => {
    const { loop, requests } = setup();
    loop.cancel();
    requests.length = 0;
    const quote = selectionAttachment({
      text: 'Compare this passage',
      truncated: false,
      tabId: 3,
      documentId: 'doc-1',
      url: 'https://example.com/',
      title: 'Article',
    });
    loop.start(
      'task-with-quote',
      { role: 'user', content: [{ type: 'text', text: 'Explain' }, quote] },
      { type: 'current-page', status: 'overview', contextId: 'task-with-quote' },
    );
    expect(requests[0]!.message).toMatchObject({
      content: [
        { type: 'text', text: 'Explain' },
        { type: 'quote', text: quote.text, source: { contextId: 'task-with-quote' } },
      ],
    });
    expect(requests[0]).not.toHaveProperty('payload');
    expect(requests[0]).not.toHaveProperty('text');
    expect(requests[0]!.execution).not.toHaveProperty('initialPage');
    expect(requests[0]!.context.pages[0]).not.toHaveProperty('selection');
    loop.accept(requests[0]!.id, action);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.taskId).toBe('task-with-quote');
    expect(requests[1]!.message).toEqual({ id: 'task-with-quote' });
    expect(requests[1]!.context).toEqual({ pages: [] });
    expect(requests[1]!.execution).toHaveProperty('observation');
    loop.cancel();
  });
  it('stays read-only across multiple chunks and sends control schemas only after adoption', async () => {
    const { loop, requests, io } = setup();
    const read = {
      kind: 'actions',
      actions: [
        { method: 'read-page', params: { contextId: '11111111-1111-4111-8111-111111111111' } },
      ],
    };
    io.execute.mockResolvedValue({
      observation: { text: 'more text' },
      results: [],
      failed: false,
      mode: 'reading',
    });
    for (let i = 0; i < 3; i++) {
      loop.accept(requests[i]!.id, read);
      await vi.waitFor(() => expect(requests).toHaveLength(i + 2));
      expect(requests[i + 1]!.execution).toMatchObject({ mode: 'reading' });
      expect(requests[i + 1]!.execution).not.toHaveProperty('tools');
      expect(() =>
        loop.accept(requests[i + 1]!.id, {
          kind: 'actions',
          actions: [{ method: 'click', params: { ref: '@invented' } }],
        }),
      ).toThrow('Choose one reading or tab action');
    }
    io.execute.mockResolvedValueOnce({
      observation: { text: 'controls' },
      results: [],
      failed: false,
      mode: 'operating',
    });
    loop.accept(requests[3]!.id, action);
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    expect(requests[4]!.execution).toMatchObject({
      mode: 'operating',
      tools: expect.arrayContaining([expect.objectContaining({ name: 'click' })]),
    });
    loop.cancel();
  });
  it('does not enter control after a failed selection and allows a final answer after a read', async () => {
    const { loop, requests, io } = setup();
    io.execute.mockResolvedValueOnce({
      observation: {},
      results: [],
      failed: true,
      mode: 'reading',
    });
    loop.accept(requests[0]!.id, action);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.execution).toMatchObject({ mode: 'reading' });
    expect(requests[1]!.execution).not.toHaveProperty('tools');
    loop.accept(requests[1]!.id, { kind: 'done', text: 'Here is the summary' });
    await vi.waitFor(() => expect(loop.active).toBe(false));
    expect(io.execute).toHaveBeenCalledTimes(1);
  });
  it('requires a content version for chunk continuation and keeps DOM reads standalone', () => {
    const read = {
      method: 'read-page',
      params: { contextId: '11111111-1111-4111-8111-111111111111', offset: 6000 },
    };
    expect(decisionSchema.safeParse({ kind: 'actions', actions: [read] }).success).toBe(false);
    expect(
      decisionSchema.safeParse({
        kind: 'actions',
        actions: [{ ...read, params: { ...read.params, contentVersion: '12000-ab' } }],
      }).success,
    ).toBe(true);
    expect(
      decisionSchema.safeParse({
        kind: 'actions',
        actions: [
          { method: 'fill', params: { ref: '@real', text: 'query' } },
          { method: 'read-page', params: { ...read.params, offset: 0 } },
        ],
      }).success,
    ).toBe(false);
  });
  it('keeps long-running work active until stop and ignores its late completion', async () => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    let release!: (result: RoundResult) => void;
    io.execute.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    loop.accept(requests[0]!.id, action);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(loop.active).toBe(true);
    expect(io.finish).not.toHaveBeenCalled();
    expect(io.execute).toHaveBeenCalledTimes(1);
    // The round watchdog abandons the hung round, but the task itself stays
    // active and waits for the Agent's next decision.
    expect(requests).toHaveLength(2);
    expect(requests[1]!.execution.results).toMatchObject([
      { error: { code: 'OPERATION_CANCELLED' } },
    ]);
    loop.cancel();
    release({ observation: {}, results: [], failed: false, mode: 'operating' });
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.active).toBe(false);
    expect(io.cancel).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    expect(io.finish).not.toHaveBeenCalled();
  });
  it('continues past former time/round limits and receipt eviction, then finishes normally', async () => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    // Once the Agent has shown progress, time alone never ends the task.
    loop.noteAgentProgress('task-1');
    for (let i = 0; i < 105; i++) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(loop.active).toBe(true);
      expect(requests[i]!.round).toBe(i + 1);
      loop.accept(requests[i]!.id, action);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(i + 2);
    }
    expect(io.execute).toHaveBeenCalledTimes(105);
    expect(io.finish).not.toHaveBeenCalled();
    expect(() => loop.accept(requests[0]!.id, action)).toThrow('no longer active');
    loop.accept(requests[105]!.id, { kind: 'done', text: 'Completed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.active).toBe(false);
    expect(io.finish).toHaveBeenCalledExactlyOnceWith('Completed', 'done', 'task-1');
  });
  it('answers ordinary chat without any browser action', async () => {
    const { loop, requests, io } = setup();
    loop.accept(requests[0]!.id, { kind: 'done', text: 'Hello' });
    await vi.waitFor(() => expect(loop.active).toBe(false));
    expect(io.execute).not.toHaveBeenCalled();
    expect(io.finish).toHaveBeenCalledWith('Hello', 'done', 'task-1');
  });
  it('automatically sends fresh evidence and memory after executing one decision', async () => {
    const { loop, requests, io } = setup();
    const id = requests[0]!.id;
    expect(loop.accept(id, action).replayed).toBe(false);
    expect(loop.accept(id, action).replayed).toBe(true);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(io.execute).toHaveBeenCalledTimes(1);
    expect(requests[1]!.execution).toMatchObject({
      memory: 'Need results',
      observation: { text: 'new page' },
    });
    expect(requests[1]!.execution).toHaveProperty('tools');
    expect(() => loop.accept(id, { kind: 'done', text: 'changed' })).toThrow('different contents');
    loop.cancel();
  });
  it('publishes user-facing summaries once after validation without exposing memory or adding requests', async () => {
    const { loop, requests, io } = setup();
    const id = requests[0]!.id;
    expect(() => loop.accept(id, { ...action, summary: 'x'.repeat(161) })).toThrow();
    expect(io.progress).not.toHaveBeenCalled();
    const decision = { ...action, summary: '打开页面查找相关信息' };
    loop.accept(id, decision);
    loop.accept(id, decision);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(io.progress).toHaveBeenCalledExactlyOnceWith('打开页面查找相关信息');
    expect(io.execute).toHaveBeenCalledTimes(1);
    loop.accept(requests[1]!.id, {
      kind: 'actions',
      actions: [{ method: 'scroll', params: { direction: 'down', pixels: 500 } }],
      memory: 'private task notes',
    });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(io.progress).toHaveBeenLastCalledWith(undefined);
    expect(JSON.stringify(io.progress.mock.calls)).not.toContain('private task notes');
    loop.cancel();
  });
  it('delivers action constraints with the browser schemas, without resending them every round', async () => {
    const { loop, requests } = setup();
    const initial = requests[0]!.execution as { tools: { name: string }[] };
    expect(initial.tools.map((tool) => tool.name)).toEqual([
      'read-page',
      'use-current-tab',
      'open',
      'tabs',
      'switch-tab',
      'close-tab',
    ]);
    loop.accept(requests[0]!.id, action);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const payload = requests[1]!.execution as {
      tools: { name: string; constraints?: string[]; examples?: unknown[] }[];
    };
    const constraints = (name: string) =>
      payload.tools.find((tool) => tool.name === name)?.constraints?.join(' ') || '';
    expect(constraints('click')).toContain('leave an already-correct state alone');
    expect(constraints('inspect')).toContain('Buffering does not justify repeatedly toggling');
    expect(constraints('inspect')).toContain('readyState >= 3');
    expect(constraints('keypress')).toContain('do not blindly retry without the ref');
    expect(payload.tools.find((tool) => tool.name === 'find')?.examples).toContainEqual({
      selector: 'video,audio',
    });
    loop.accept(requests[1]!.id, {
      kind: 'actions',
      actions: [{ method: 'find', params: { selector: 'video,audio' } }],
    });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]!.execution).not.toHaveProperty('tools');
    expect(requests[2]!.execution).not.toHaveProperty('instructions');
    loop.cancel();
  });
  it('validates the entire batch before consuming the pending decision', () => {
    const { loop, requests, io } = setup();
    const id = requests[0]!.id;
    expect(() =>
      loop.accept(id, {
        kind: 'actions',
        actions: [
          { method: 'fill', params: { ref: '@a', text: 'hello' } },
          { method: 'click', params: {} },
        ],
      }),
    ).toThrow();
    expect(io.execute).not.toHaveBeenCalled();
    expect(loop.accept(id, action).accepted).toBe(true);
    loop.cancel();
  });
  it('rejects a decision after stop and ignores old work completion', async () => {
    const { loop, requests, io } = setup();
    let release!: () => void;
    io.execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ observation: { text: '' }, results: [], failed: false, mode: 'operating' });
        }),
    );
    loop.accept(requests[0]!.id, action);
    loop.cancel();
    release();
    await Promise.resolve();
    expect(requests).toHaveLength(1);
    loop.start(
      'new-turn',
      { role: 'user', content: [{ type: 'text', text: 'new' }] },
      { type: 'current-page', status: 'unavailable' },
    );
    const next = requests[1]!.id;
    loop.cancel();
    expect(() => loop.accept(next, action)).toThrow('no longer active');
    expect(io.finish).not.toHaveBeenCalled();
  });
  it('keeps the same request pending for a delayed valid decision without replaying input', async () => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    expect(() => loop.accept(requests[0]!.id, { kind: 'done', text: '' })).toThrow();
    expect(() => loop.accept('unknown', action)).toThrow('no longer active');
    // An Agent that has shown progress may take arbitrarily long to decide.
    loop.noteAgentProgress('task-1');
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(loop.active).toBe(true);
    expect(loop.pendingId).toBe(requests[0]!.id);
    expect(requests).toHaveLength(1);
    expect(io.execute).not.toHaveBeenCalled();
    expect(io.finish).not.toHaveBeenCalled();
    loop.accept(requests[0]!.id, { kind: 'done', text: 'Delayed answer' });
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.active).toBe(false);
    expect(io.finish).toHaveBeenCalledExactlyOnceWith('Delayed answer', 'done', 'task-1');
  });
  it('uses the worker language for interrupted task text and keeps localization metadata', async () => {
    const { loop, requests, io } = setup();
    setWorkerLanguage('zh-CN');
    io.execute.mockRejectedValueOnce(new Error('Transport detail'));
    loop.accept(requests[0]!.id, action);
    await vi.waitFor(() => expect(loop.active).toBe(false));
    expect(io.finish).toHaveBeenCalledWith(
      expect.stringContaining('浏览器任务中断'),
      'interrupted',
      'task-1',
      { kind: 'interrupted' },
    );
  });
  it('returns consecutive action failures for new decisions until the Agent reports a blocker', async () => {
    const { loop, requests, io } = setup();
    const failure = { method: 'open', status: 'error', error: { code: 'COMMAND_EXPIRED' } };
    io.execute.mockResolvedValue({
      observation: { text: '' },
      results: [failure],
      failed: true,
      mode: 'reading',
    });
    for (let i = 0; i < 5; i++) {
      expect(io.execute).toHaveBeenCalledTimes(i);
      const decision = {
        ...action,
        actions: [{ method: 'open', params: { url: `https://example.com/${i}` } }],
      };
      loop.accept(requests[i]!.id, decision);
      expect(loop.accept(requests[i]!.id, decision).replayed).toBe(true);
      await vi.waitFor(() => expect(io.execute).toHaveBeenCalledTimes(i + 1));
      await Promise.resolve();
      expect(requests[i + 1]!.execution).toMatchObject({ failed: true, results: [failure] });
      expect(io.finish).not.toHaveBeenCalled();
    }
    loop.accept(requests[5]!.id, { kind: 'blocked', text: 'Site is unavailable' });
    await vi.waitFor(() => expect(loop.active).toBe(false));
    expect(requests).toHaveLength(6);
    expect(io.finish).toHaveBeenCalledExactlyOnceWith('Site is unavailable', 'blocked', 'task-1');
  });
  it('permits known form edits plus one final action, but not speculative multi-page batches', () => {
    const fill = { method: 'fill', params: { ref: '@real', text: 'query' } };
    expect(
      decisionSchema.safeParse({
        kind: 'actions',
        actions: [fill, { method: 'keypress', params: { key: 'Enter' } }],
      }).success,
    ).toBe(true);
    expect(
      decisionSchema.safeParse({ ...action, actions: [action.actions[0], fill] }).success,
    ).toBe(false);
    expect(decisionSchema.safeParse({ ...action, actions: Array(6).fill(fill) }).success).toBe(
      false,
    );
  });
});

it('records findings before scroll, keeps notes across rounds and refuses incomplete done', async () => {
  const { loop, requests, io } = setup();
  loop.accept(requests[0]!.id, action);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  const finding = {
    key: 'a',
    title: 'App A',
    summary: 'Observed candidate',
    sourceUrl: 'https://example.com',
    position: 1,
  };
  const record = {
    method: 'record-findings',
    params: { collection: 'list', targetCount: 2, items: [finding] },
  };
  const scroll = { method: 'scroll', params: { direction: 'down' } };
  loop.accept(requests[1]!.id, { kind: 'actions', actions: [record, scroll] });
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(io.execute.mock.calls.at(-1)?.[0]).toEqual([scroll]);
  expect(requests[2]!.execution.research?.collections[0]).toMatchObject({
    collected: 1,
    remaining: 1,
  });
  loop.accept(requests[2]!.id, { kind: 'done', text: 'All done' });
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(io.finish).not.toHaveBeenCalled();
  expect(requests[3]!.execution.results).toContainEqual(
    expect.objectContaining({ status: 'incomplete' }),
  );
  loop.accept(requests[3]!.id, {
    kind: 'actions',
    actions: [{ method: 'read-findings', params: {} }],
  });
  await vi.waitFor(() => expect(requests).toHaveLength(5));
  expect(io.execute).toHaveBeenCalledTimes(2);
  expect(requests[4]!.execution.results).toContainEqual(
    expect.objectContaining({
      result: expect.objectContaining({ items: [expect.objectContaining(finding)] }),
    }),
  );
  loop.accept(requests[4]!.id, { kind: 'blocked', text: 'Only one of two entries could be read' });
  await vi.waitFor(() => expect(loop.active).toBe(false));
  expect(io.finish).toHaveBeenCalledWith(expect.any(String), 'blocked', 'task-1');
  loop.start(
    'new',
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { type: 'current-page', status: 'unavailable' },
  );
  expect(requests.at(-1)!.execution.research).toBeUndefined();
  loop.cancel();
});

it('notes reuse the last text observation without retransmitting screenshot bytes', async () => {
  const { loop, requests, io } = setup();
  io.execute.mockResolvedValueOnce({
    mode: 'operating',
    failed: false,
    results: [],
    observation: { page: { text: 'Observed page', screenshot: { type: 'image', data: 'pixels' } } },
  });
  loop.accept(requests[0]!.id, action);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  loop.accept(requests[1]!.id, {
    kind: 'actions',
    actions: [{ method: 'record-findings', params: { collection: 'notes', items: [] } }],
  });
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]!.execution.observation).toEqual({
    reused: true,
    page: { text: 'Observed page' },
  });
  expect(io.execute).toHaveBeenCalledTimes(1);
  loop.cancel();
});

describe('abandoned executions', () => {
  const hang = (io: ReturnType<typeof setup>['io']) =>
    io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));

  it('agent-cancel releases the executing request and issues a fresh request', async () => {
    const { loop, requests, io } = setup();
    hang(io);
    loop.accept(requests[0]!.id, action);
    await Promise.resolve();
    expect(loop.currentRequestId).toBe(requests[0]!.id);
    expect(loop.cancelExecution('unknown-id')).toEqual({ cancelled: false });
    expect(requests).toHaveLength(1);
    expect(loop.cancelExecution(requests[0]!.id, 'caller timeout')).toEqual({ cancelled: true });
    expect(requests).toHaveLength(2);
    expect(loop.currentRequestId).toBe(requests[1]!.id);
    expect(requests[1]!.execution.results).toMatchObject([
      { status: 'error', error: { code: 'OPERATION_CANCELLED' } },
    ]);
    // A second cancel for the same id is stale.
    expect(loop.cancelExecution(requests[0]!.id)).toEqual({ cancelled: false });
    loop.cancel();
  });

  it('a late result from the abandoned round does not produce another request', async () => {
    const { loop, requests, io } = setup();
    let finish!: (value: RoundResult) => void;
    io.execute.mockImplementationOnce(
      () =>
        new Promise<RoundResult>((resolve) => {
          finish = resolve;
        }),
    );
    loop.accept(requests[0]!.id, action);
    await Promise.resolve();
    loop.cancelExecution(requests[0]!.id);
    finish({ observation: { text: 'late' }, results: [], failed: false, mode: 'operating' });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(requests).toHaveLength(2);
    expect(loop.pendingId).toBe(requests[1]!.id);
    loop.cancel();
  });

  it.each(['done', 'blocked'] as const)(
    '%s for the executing request ends the turn instead of DECISION_CONFLICT',
    async (kind) => {
      const { loop, requests, io } = setup();
      hang(io);
      loop.accept(requests[0]!.id, action);
      await Promise.resolve();
      expect(loop.accept(requests[0]!.id, { kind, text: 'Gave up' })).toEqual({
        accepted: true,
        replayed: false,
      });
      await Promise.resolve();
      expect(io.finish).toHaveBeenCalledWith('Gave up', kind, 'task-1');
      expect(loop.taskId).toBeUndefined();
    },
  );

  it('keeps DECISION_CONFLICT for a changed actions decision on the executing request', async () => {
    const { loop, requests, io } = setup();
    hang(io);
    loop.accept(requests[0]!.id, action);
    await Promise.resolve();
    expect(() =>
      loop.accept(requests[0]!.id, {
        ...action,
        actions: [{ method: 'open', params: { url: 'https://example.org' } }],
      }),
    ).toThrow('different contents');
    loop.cancel();
  });
});

describe('action timeoutMs', () => {
  const find = (extra: Record<string, unknown>) => ({
    kind: 'actions',
    actions: [{ method: 'find', params: { selector: 'x' }, ...extra }],
  });
  it('accepts integers in [1000, 300000] and rejects anything else', () => {
    expect(decisionSchema.safeParse(find({ timeoutMs: 1000 })).success).toBe(true);
    expect(decisionSchema.safeParse(find({ timeoutMs: 300000 })).success).toBe(true);
    for (const timeoutMs of [999, 300001, 1500.5, '60000', null])
      expect(decisionSchema.safeParse(find({ timeoutMs })).success).toBe(false);
  });
  it('does not apply to methods without a default budget', () => {
    const parsed = decisionSchema.safeParse({
      kind: 'actions',
      actions: [
        {
          method: 'recover-control',
          params: { recoveryId: '22222222-2222-4222-8222-222222222222' },
          timeoutMs: 5000,
        },
      ],
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('does not apply');
  });
  it('documents the override and the timeout retry policy for the Agent', () => {
    const { requests, loop } = setup();
    expect(requests[0]!.execution.instructions).toContain(
      'only for actions you expect to be\nslow; max 300000',
    );
    expect(requests[0]!.execution.instructions).toContain('reply blocked and explain why');
    loop.cancel();
  });
});

describe('cancelled and replaced executions', () => {
  const capture = (io: ReturnType<typeof setup>['io']) => {
    let assertActive!: () => void;
    let fail!: (error: unknown) => void;
    (
      io.execute as unknown as {
        mockImplementationOnce(fn: (a: unknown, b: unknown) => Promise<RoundResult>): void;
      }
    ).mockImplementationOnce(
      (_actions, active) =>
        new Promise<RoundResult>((_, reject) => {
          assertActive = active as () => void;
          fail = reject;
        }),
    );
    return { assertActive: () => assertActive(), fail: (e: unknown) => fail(e) };
  };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('accepts done for a request the Relay already cancelled (caller killed, then done)', async () => {
    const { loop, requests, io } = setup();
    capture(io);
    loop.accept(requests[0]!.id, action);
    await flush();
    expect(loop.cancelExecution(requests[0]!.id, 'caller disconnected').cancelled).toBe(true);
    expect(requests).toHaveLength(2);
    expect(loop.accept(requests[0]!.id, { kind: 'done', text: 'Finished anyway' })).toEqual({
      accepted: true,
      replayed: false,
    });
    await vi.waitFor(() =>
      expect(io.finish).toHaveBeenCalledWith('Finished anyway', 'done', 'task-1'),
    );
    expect(() => loop.accept(requests[1]!.id, action)).toThrow();
  });

  it('keeps DECISION_CONFLICT for a cancelled request once its follow-up was answered', async () => {
    const { loop, requests, io } = setup();
    capture(io);
    loop.accept(requests[0]!.id, action);
    await flush();
    loop.cancelExecution(requests[0]!.id);
    io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));
    loop.accept(requests[1]!.id, action);
    expect(() => loop.accept(requests[0]!.id, { kind: 'done', text: 'Late' })).toThrow(
      'different contents',
    );
    loop.cancel();
  });

  it.each(['executing', 'cancelled'] as const)(
    'requires the latest owner input before a %s request may end the turn',
    async (state) => {
      const { loop, requests, io } = setup();
      capture(io);
      loop.accept(requests[0]!.id, action);
      await flush();
      if (state === 'cancelled') loop.cancelExecution(requests[0]!.id);
      loop.steer(
        'u1',
        { role: 'user', content: [{ type: 'text', text: 'Actually do something else' }] },
        { type: 'current-page', status: 'unavailable' },
      );
      expect(() => loop.accept(requests[0]!.id, { kind: 'done', text: 'Old goal' })).toThrow(
        'New owner input',
      );
      expect(io.finish).not.toHaveBeenCalled();
      loop.accept(requests[0]!.id, { kind: 'done', text: 'Merged answer' }, 'u1');
      await vi.waitFor(() =>
        expect(io.finish).toHaveBeenCalledWith('Merged answer', 'done', 'task-1'),
      );
    },
  );

  it('stops a cancelled round at its next browser step', async () => {
    const { loop, requests, io } = setup();
    const round = capture(io);
    loop.accept(requests[0]!.id, action);
    await flush();
    expect(() => round.assertActive()).not.toThrow();
    loop.cancelExecution(requests[0]!.id);
    expect(() => round.assertActive()).toThrow('Turn stopped');
    loop.cancel();
  });

  it('ignores an error from a cancelled round instead of ending the turn', async () => {
    const { loop, requests, io } = setup();
    const round = capture(io);
    loop.accept(requests[0]!.id, action);
    await flush();
    loop.cancelExecution(requests[0]!.id);
    round.fail(Object.assign(new Error('late failure'), { code: 'BROWSER_ERROR' }));
    await flush();
    expect(io.finish).not.toHaveBeenCalled();
    expect(loop.pendingId).toBe(requests[1]!.id);
    loop.cancel();
  });
});

it('applies the research gate when done takes over a hung execution', async () => {
  const { loop, requests, io } = setup();
  loop.accept(requests[0]!.id, action);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));
  const record = {
    method: 'record-findings',
    params: {
      collection: 'list',
      targetCount: 2,
      items: [
        { key: 'a', title: 'A', summary: 'S', sourceUrl: 'https://example.com', position: 1 },
      ],
    },
  };
  loop.accept(requests[1]!.id, {
    kind: 'actions',
    actions: [record, { method: 'scroll', params: { direction: 'down' } }],
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  loop.accept(requests[1]!.id, { kind: 'done', text: 'Early' });
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(io.finish).not.toHaveBeenCalled();
  expect(requests[2]!.execution.results).toContainEqual(
    expect.objectContaining({ status: 'incomplete' }),
  );
  loop.cancel();
});

describe('round watchdog (OPENM-1425)', () => {
  afterEach(() => vi.useRealTimers());
  it('budgets strictly above every per-action budget and skips untimed rounds', () => {
    const open = { method: 'open', params: { url: 'https://example.com' } } as LoopAction;
    expect(roundWatchdogMs([open])).toBe(60_000 + 15_000 + 120_000);
    expect(roundWatchdogMs([{ ...open, timeoutMs: 300_000 }])).toBe(300_000 + 15_000 + 120_000);
    expect(
      roundWatchdogMs([{ method: 'use-current-tab', params: {} } as unknown as LoopAction]),
    ).toBeUndefined();
  });
  it('abandons a round that never reports, via the OPERATION_CANCELLED path', async () => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));
    loop.accept(requests[0]!.id, action);
    await vi.advanceTimersByTimeAsync(roundWatchdogMs(action.actions as LoopAction[])! - 1);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.execution.results).toMatchObject([
      {
        status: 'error',
        error: { code: 'OPERATION_CANCELLED', message: expect.stringContaining('round watchdog') },
      },
    ]);
    expect(loop.active).toBe(true);
    loop.cancel();
  });
  it('is cleared when the round reports in time', async () => {
    vi.useFakeTimers();
    const { loop, requests } = setup();
    loop.accept(requests[0]!.id, action);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(requests).toHaveLength(2);
    loop.cancel();
  });
  it('relay agent-cancel with reason execution-timeout abandons the executing round', async () => {
    const { loop, requests, io } = setup();
    io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));
    loop.accept(requests[0]!.id, action);
    await Promise.resolve();
    expect(loop.cancelExecution(requests[0]!.id, 'execution-timeout')).toEqual({
      cancelled: true,
    });
    expect(requests[1]!.execution.results).toMatchObject([
      {
        error: {
          code: 'OPERATION_CANCELLED',
          message: expect.stringContaining('execution-timeout'),
        },
      },
    ]);
    loop.cancel();
  });
});

describe('first-response timeout (GitHub #32)', () => {
  afterEach(() => vi.useRealTimers());
  it('ends a turn whose first request gets no Agent progress', async () => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    await vi.advanceTimersByTimeAsync(AGENT_FIRST_RESPONSE_TIMEOUT_MS - 1);
    expect(io.finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(io.finish).toHaveBeenCalledWith(expect.any(String), 'interrupted', 'task-1', {
      kind: 'agent-not-responding',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.active).toBe(false);
    expect(() => loop.accept(requests[0]!.id, action)).toThrow(
      expect.objectContaining({ code: 'STALE_DECISION' }),
    );
  });
  it.each(['activity', 'decision'])('any Agent %s disarms it', async (kind) => {
    vi.useFakeTimers();
    const { loop, requests, io } = setup();
    io.execute.mockImplementationOnce(() => new Promise<RoundResult>(() => {}));
    if (kind === 'activity') loop.noteAgentProgress('task-1');
    else
      loop.accept(requests[0]!.id, {
        ...action,
        actions: [
          {
            method: 'use-current-tab',
            params: { contextId: '11111111-1111-4111-8111-111111111111' },
          },
        ],
      });
    await vi.advanceTimersByTimeAsync(AGENT_FIRST_RESPONSE_TIMEOUT_MS * 2);
    expect(io.finish).not.toHaveBeenCalled();
    expect(loop.active).toBe(true);
    loop.cancel();
  });
  it('cancel clears the timer', async () => {
    vi.useFakeTimers();
    const { loop, io } = setup();
    loop.cancel();
    await vi.advanceTimersByTimeAsync(AGENT_FIRST_RESPONSE_TIMEOUT_MS);
    expect(io.finish).not.toHaveBeenCalled();
  });
});
