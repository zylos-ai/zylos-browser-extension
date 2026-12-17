import {
  browserPageVersion,
  currentControl,
  matchesCurrentControlScope,
  controlLossRevision,
  currentGrant,
  flushTaskPopups,
  taskPopupOpener,
  currentControlRecovery,
  autoRecoverControl,
  restoreRecoveredRefs,
  PAGE_STATE_NOTE,
  networkObservationRevision,
} from './automation/executor';
import type { LoopAction, RoundResult } from './browser-loop';
import { consumeRecoveredWithoutInput } from './automation/input-checkpoint';
import { ControlLoss, ControlSuspended, type ControlInterruption } from './control-loss';
import { consumeInputRecovery } from './automation/input-checkpoint';
import { DeadlineExceeded, drainWithin, withDeadline } from './deadline';

type Call = (
  method: string,
  params: Record<string, unknown>,
  requestId: string,
  timeoutMs?: number,
) => Promise<unknown>;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const networkReads = new Set(['network-requests', 'network-read']);
const reads = new Set(['find', 'inspect', 'frames', 'observe', 'wait-for-page']);
const navigations = new Set([
  'open',
  'new-tab',
  'back',
  'forward',
  'reload',
  'switch-tab',
  'use-current-tab',
]);
function errorInfo(error: unknown) {
  const e = error as { code?: string; message?: string };
  return { code: e?.code || 'BROWSER_ERROR', message: String(e?.message || error).slice(0, 1000) };
}

// Mechanical browser state transitions belong here, never in the model prompt
// or relay. Reads can retry after navigation; mutations are issued exactly once.
export async function runBrowserRound(
  actions: LoopAction[],
  call: Call,
  assertActive: () => void,
  requestId: string,
  hasUpdates: () => boolean = () => false,
  expectedControl = false,
  beforeOperation: () => Promise<void> = async () => {},
): Promise<RoundResult> {
  let startLoss = controlLossRevision();
  const hadControl = expectedControl || !!currentControl();
  let closedLastTaskTab = false;
  const results: ControlInterruption['results'] = actions.map(({ method }) => ({
    method,
    outcome: 'not-executed',
  }));
  const lost = () =>
    controlLossRevision() !== startLoss || (hadControl && !currentControl() && !closedLastTaskTab);
  const guarded: Call = async (method, params, id, timeoutMs) => {
    await beforeOperation();
    assertActive();
    if (lost()) throw Object.assign(new Error('Control lost'), { code: 'STOPPED' });
    const index = actions.findIndex((_, i) => id === `${requestId}:${i}`);
    if (index >= 0) results[index]!.outcome = 'uncertain';
    const value = await (timeoutMs === undefined
      ? call(method, params, id)
      : call(method, params, id, timeoutMs));
    const skipped = consumeRecoveredWithoutInput(value);
    if (
      index >= 0 &&
      ['fill', 'type'].includes(method) &&
      skipped &&
      matchesCurrentControlScope(skipped.scope) &&
      skipped.beforeLoss === startLoss &&
      skipped.afterLoss === controlLossRevision()
    ) {
      results[index]!.outcome = 'not-executed';
      startLoss = skipped.afterLoss;
      throw new RecoveredPageChanged(skipped.recovered);
    }
    const recoveryProof = consumeInputRecovery(value);
    if (
      index >= 0 &&
      ['fill', 'type'].includes(method) &&
      recoveryProof &&
      matchesCurrentControlScope(recoveryProof.scope) &&
      recoveryProof.beforeLoss === startLoss &&
      recoveryProof.afterLoss === controlLossRevision() &&
      recoveryProof.afterLoss > recoveryProof.beforeLoss
    ) {
      startLoss = recoveryProof.afterLoss;
      restoreRecoveredRefs(refsIn(actions.slice(index + 1)));
    }
    if (index >= 0) results[index]!.outcome = 'completed';
    if (
      method === 'close-tab' &&
      (value as { controlEnded?: boolean } | undefined)?.controlEnded === true
    )
      closedLastTaskTab = true;
    if (lost()) throw Object.assign(new Error('Control lost'), { code: 'STOPPED' });
    return value;
  };
  try {
    if (actions.length === 1 && actions[0]!.method === 'inspect-recovery-frames') {
      const recovery = (await guarded(
        'inspect-recovery-frames',
        actions[0]!.params,
        `${requestId}:0`,
      )) as import('./control-loss').ControlRecovery;
      return {
        mode: 'recovery',
        recovery,
        observation: { inspection: recovery.inspection },
        results: [{ method: 'inspect-recovery-frames', status: 'success' }],
        failed: false,
      };
    }
    if (actions.length === 1 && actions[0]!.method === 'recover-control') {
      let value: unknown;
      try {
        value = await guarded('recover-control', actions[0]!.params, `${requestId}:0`);
      } catch (error) {
        // Chrome refused a reattachment without removal because a foreign extension
        // frame is still embedded. The executor re-armed the lease; ask again.
        const rearmed = currentControlRecovery();
        if (
          errorInfo(error).code === 'FOREIGN_FRAME_PRESENT' &&
          rearmed &&
          rearmed.recoveryId !== actions[0]!.params?.recoveryId
        )
          throw new ControlSuspended(rearmed, [
            { method: 'recover-control', outcome: 'not-executed' },
          ]);
        throw error;
      }
      const recovered = value as {
        observation: unknown;
        target: unknown;
        removal?: unknown;
        pageMayHaveChanged?: true;
      };
      return {
        mode: 'operating',
        observation: {
          page: recovered.observation,
          target: recovered.target,
          recovery: {
            recovered: true,
            replayed: false,
            ...(recovered.removal ? { removal: recovered.removal } : {}),
            ...(recovered.pageMayHaveChanged ? { pageMayHaveChanged: true } : {}),
          },
        },
        results: [
          {
            method: 'recover-control',
            status: 'success',
            replayed: false,
            ...(recovered.pageMayHaveChanged ? { note: PAGE_STATE_NOTE } : {}),
          },
        ],
        failed: false,
      };
    }
    const result = await executeRound(
      actions,
      guarded,
      assertActive,
      requestId,
      hasUpdates,
      beforeOperation,
    );
    if (
      lost() ||
      (result.mode === 'reading' &&
        results.some(
          (r) =>
            r.outcome === 'completed' &&
            ['open', 'use-current-tab', 'new-tab', 'switch-tab'].includes(r.method),
        ))
    )
      throw Object.assign(new Error('Control lost'), { code: 'STOPPED' });
    return result;
  } catch (error) {
    if (error instanceof RecoveredPageChanged) {
      assertActive();
      return recoveredRound(error.recovered, results);
    }
    const suspended = currentControlRecovery();
    if (suspended && !actions.some((action) => action.method === 'recover-control')) {
      const resumed = await resumeAfterAutomaticRecovery(
        actions,
        results,
        call,
        assertActive,
        requestId,
        hasUpdates,
        beforeOperation,
      );
      if (resumed) return resumed;
      throw new ControlSuspended(currentControlRecovery() ?? suspended, results);
    }
    if (lost() || ['STOPPED', 'TASK_TAB_UNAVAILABLE'].includes(errorInfo(error).code))
      throw new ControlLoss({
        reason: 'CONTROL_LOST',
        results,
        observation: 'unavailable',
        resume: 'new-user-message-required',
      });
    throw error;
  }
}

const refPattern = /^@?[a-f0-9]{8}-e\d+$/;
const refsIn = (actions: LoopAction[]) =>
  actions.flatMap((action) =>
    Object.values(action.params ?? {}).filter(
      (value): value is string => typeof value === 'string' && refPattern.test(value),
    ),
  );

/**
 * The extension reattaches once by itself after a transient detach. Actions that
 * never started continue only when nothing before them is uncertain; an uncertain
 * action is reported for the Agent to verify and is never repeated here.
 */
class RecoveredPageChanged extends Error {
  constructor(
    readonly recovered: { observation: unknown; target: unknown; pageMayHaveChanged?: true },
  ) {
    super('Recovered; page may have changed');
  }
}

/** Fresh evidence after an automatic recovery that does not continue the batch. */
function recoveredRound(
  recovered: { observation: unknown; target: unknown; pageMayHaveChanged?: true },
  results: ControlInterruption['results'],
): RoundResult {
  const done = results
    .filter((r) => r.outcome === 'completed')
    .map((r) => ({ method: r.method, status: 'success' }));
  const uncertain = results.filter((r) => r.outcome === 'uncertain');
  const remaining = results.filter((r) => r.outcome === 'not-executed');
  const automatic = {
    method: 'recover-control',
    status: 'success',
    automatic: true,
    replayed: false,
    note: recovered.pageMayHaveChanged
      ? `Browser control was briefly interrupted and reattached by the extension. ${PAGE_STATE_NOTE}`
      : 'Browser control was briefly interrupted and reattached by the extension.',
  };
  return {
    mode: 'operating',
    observation: {
      page: recovered.observation,
      target: recovered.target,
      recovery: {
        recovered: true,
        automatic: true,
        replayed: false,
        ...(recovered.pageMayHaveChanged ? { pageMayHaveChanged: true } : {}),
      },
    },
    results: [
      ...done,
      ...uncertain.map((r) => ({
        method: r.method,
        status: 'uncertain',
        note: 'Control was interrupted while this action ran. Verify the page before repeating it.',
      })),
      automatic,
      ...(remaining.length
        ? [
            {
              status: 'skipped',
              count: remaining.length,
              reason: uncertain.length
                ? 'Remaining actions need a fresh decision after the uncertain action.'
                : recovered.pageMayHaveChanged
                  ? 'The page may have changed during the interruption. Remaining actions need a fresh decision.'
                  : 'New owner input arrived. Remaining actions need a fresh decision.',
            },
          ]
        : []),
    ],
    failed: uncertain.length > 0,
  };
}

async function resumeAfterAutomaticRecovery(
  actions: LoopAction[],
  results: ControlInterruption['results'],
  call: Call,
  assertActive: () => void,
  requestId: string,
  hasUpdates: () => boolean,
  beforeOperation: () => Promise<void>,
): Promise<RoundResult | undefined> {
  const recovered = (await autoRecoverControl()) as
    { observation: unknown; target: unknown; pageMayHaveChanged?: true } | undefined;
  if (!recovered) return undefined;
  assertActive();
  const done = results
    .filter((r) => r.outcome === 'completed')
    .map((r) => ({ method: r.method, status: 'success' }));
  const uncertain = results.filter((r) => r.outcome === 'uncertain');
  const remaining = actions.filter((_, i) => results[i]!.outcome === 'not-executed');
  const automatic = {
    method: 'recover-control',
    status: 'success',
    automatic: true,
    replayed: false,
    note: recovered.pageMayHaveChanged
      ? `Browser control was briefly interrupted and reattached by the extension. ${PAGE_STATE_NOTE}`
      : 'Browser control was briefly interrupted and reattached by the extension.',
  };
  // The page may no longer match the plan the remaining actions were chosen for.
  if (!uncertain.length && remaining.length && !hasUpdates() && !recovered.pageMayHaveChanged) {
    restoreRecoveredRefs(refsIn(remaining));
    try {
      const continued = await runBrowserRound(
        remaining,
        call,
        assertActive,
        `${requestId}~resume`,
        hasUpdates,
        true,
        beforeOperation,
      );
      return { ...continued, results: [...done, automatic, ...continued.results] };
    } catch (error) {
      const prefix = results.filter((r) => r.outcome === 'completed');
      if (error instanceof ControlSuspended)
        throw new ControlSuspended(error.recovery, [...prefix, ...error.results]);
      if (error instanceof ControlLoss)
        throw new ControlLoss({
          ...error.interruption,
          results: [...prefix, ...error.interruption.results],
        });
      throw error;
    }
  }
  return recoveredRound(recovered, results);
}

async function executeRound(
  actions: LoopAction[],
  call: Call,
  assertActive: () => void,
  requestId: string,
  hasUpdates: () => boolean,
  beforeOperation: () => Promise<void>,
): Promise<RoundResult> {
  await beforeOperation();
  assertActive();
  // A standalone DOM read is already its own observation. In particular, it
  // must not fall through to CDP snapshot/settle/tabs or establish task control.
  if (actions.length === 1 && actions[0]!.method === 'read-page') {
    const action = actions[0]!;
    assertActive();
    try {
      const page = await call(action.method, action.params, `${requestId}:0`, action.timeoutMs);
      assertActive();
      return {
        mode: currentControl() ? 'operating' : 'reading',
        observation: { page },
        results: [
          { method: 'read-page', status: 'success', result: { includedInObservation: true } },
        ],
        failed: false,
      };
    } catch (error) {
      assertActive();
      if (errorInfo(error).code === 'STOPPED') throw error;
      return {
        mode: currentControl() ? 'operating' : 'reading',
        observation: { available: false, error: errorInfo(error) },
        results: [{ method: 'read-page', status: 'error', error: errorInfo(error) }],
        failed: true,
      };
    }
  }
  const results: Array<{ method?: string; status: string; [key: string]: unknown }> = [];
  const captureRevision = actions.some(({ method }) => networkReads.has(method))
    ? networkObservationRevision()
    : undefined;
  const output = (value: (typeof results)[number]) => {
    if (value.status !== 'success' || !value.method || !networkReads.has(value.method))
      return value;
    if (networkObservationRevision() === captureRevision) return value;
    failed = true;
    return {
      method: value.method,
      status: 'error',
      error: { code: 'NETWORK_SCOPE_CHANGED', message: 'Observation ended before delivery' },
    };
  };
  let failed = false;
  let suppliedObservation: unknown;
  for (let i = 0; i < actions.length; i++) {
    await beforeOperation();
    assertActive();
    if (hasUpdates()) {
      results.push({
        status: 'skipped',
        count: actions.length - i,
        reason: 'New owner input arrived. Remaining actions need a fresh decision.',
      });
      break;
    }
    const action = actions[i]!;
    const before = currentControl();
    const version = browserPageVersion();
    let actionCompleted = false;
    try {
      const result = await call(
        action.method,
        action.params,
        `${requestId}:${i}`,
        action.timeoutMs,
      );
      assertActive();
      actionCompleted = true;
      results.push({
        method: action.method,
        status: 'success',
        result: reads.has(action.method) ? { includedInObservation: true } : result,
      });
      // Do not retain a file across a second browser operation or combine
      // it with a large screenshot. Further actions require fresh refs.
      if (action.method === 'download-file')
        return {
          mode: 'operating',
          observation: { available: false, reason: 'Observe again for fresh refs.' },
          results,
          failed: false,
        };
      if (reads.has(action.method)) suppliedObservation = result;
      else if (
        navigations.has(action.method) ||
        ['click', 'click-and-copy', 'keypress', 'scroll', 'check', 'select', 'hover'].includes(
          action.method,
        )
      ) {
        const settled = await settle(before, action.method, call, assertActive, requestId);
        results.push({ method: 'settle', ...settled });
      }
    } catch (error) {
      assertActive();
      if (error instanceof RecoveredPageChanged) throw error;
      if (['STOPPED', 'TASK_TAB_UNAVAILABLE'].includes(errorInfo(error).code)) throw error;
      failed = true;
      results.push({
        method: actionCompleted ? 'settle' : action.method,
        status: 'error',
        error: errorInfo(error),
      });
      break;
    }
    if (browserPageVersion() !== version && i + 1 < actions.length) {
      results.push({
        status: 'skipped',
        count: actions.length - i - 1,
        reason: 'Page changed; remaining actions need a fresh decision.',
      });
      break;
    }
  }
  assertActive();
  if (!currentControl())
    return {
      mode: 'reading',
      observation: { available: false, reason: 'No selected task page' },
      results: results.map(output),
      failed,
    };
  let observation: unknown = suppliedObservation;
  const readSnapshot = async (stage = 'state') => {
    for (let attempt = 0; attempt < 3; attempt++) {
      assertActive();
      try {
        return await call('snapshot', { viewport: true }, `${requestId}:${stage}:${attempt}`);
      } catch (error) {
        const info = errorInfo(error);
        if (['STOPPED', 'TASK_TAB_UNAVAILABLE'].includes(info.code)) throw error;
        if (['PAGE_CHANGED', 'PAGE_LOADING'].includes(info.code) && attempt < 2) {
          await delay(200);
          continue;
        }
        failed = true;
        return { available: false, error: info };
      }
    }
  };
  // find/inspect refs remain valid: do not clear them with a redundant snapshot.
  if (observation === undefined) observation = await readSnapshot();
  assertActive();
  const tabs = await call('tabs', { scope: 'task' }, `${requestId}:tabs`);
  assertActive();
  // Cap page text before transport; retain attachment data for the Agent host.
  let remaining = 20000;
  const bounded = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const allowed = Math.max(0, Math.min(remaining, 12000));
      remaining -= Math.min(allowed, value.length);
      if (value.length <= allowed) return value;
      const part = value.slice(0, allowed);
      return (
        part.slice(0, Math.max(0, part.lastIndexOf('\n'))) +
        '\n[truncated; use targeted find/inspect or scroll]'
      );
    }
    if (Array.isArray(value)) return value.slice(0, 100).map(bounded);
    if (!value || typeof value !== 'object') return value;
    // An attachment's MIME, ID and filename are protocol metadata, not page prose.
    // Truncating them can make otherwise valid image bytes unreadable on Remote.
    if (
      'type' in value &&
      ['image', 'file'].includes(String(value.type)) &&
      ('data' in value || 'uploadId' in value)
    )
      return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, key === 'data' ? item : bounded(item)]),
    );
  };
  return {
    mode: 'operating',
    observation: {
      page: bounded(observation),
      tabs,
      target: currentGrant(),
    },
    results: results.map((value) =>
      value.method && networkReads.has(value.method) ? output(value) : bounded(value),
    ),
    failed,
  };
}

/** Wall-clock cap for post-action settling; never let one round wedge the task. */
export const SETTLE_HARD_LIMIT_MS = 10_000;
/** Popup adoption is mechanical bookkeeping; settle waits for it only briefly. */
export const POPUP_FLUSH_LIMIT_MS = 2_000;
/** A single tab lookup should be instant; a hung one means the tab is wedged. */
const TAB_LOOKUP_LIMIT_MS = 2_000;
const settleLoading = (started: number, extra: Record<string, unknown> = {}) => ({
  status: 'loading',
  note: 'Load settling budget reached; inspect current evidence, do not repeat the preceding action.',
  durationMs: Date.now() - started,
  ...extra,
});

// The 8s loop budget is only checked between iterations; any awaited Chrome
// call inside can hang indefinitely (OPENM-1425). The hard race guarantees the
// round reports evidence, and the abandoned flag stops the loser from acting.
async function settle(
  before: ReturnType<typeof currentControl>,
  method: string,
  call: Call,
  assertActive: () => void,
  requestId: string,
) {
  const started = Date.now();
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = () => {
    if (abandoned) throw Object.assign(new Error('Settle abandoned'), { code: 'SETTLE_ABANDONED' });
    assertActive();
  };
  const work = settleLoop(before, method, call, guard, requestId, started);
  try {
    return await Promise.race([
      work,
      new Promise<ReturnType<typeof settleLoading>>((resolve) => {
        timer = setTimeout(() => {
          abandoned = true;
          resolve(settleLoading(started, { timedOut: true }));
        }, SETTLE_HARD_LIMIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    abandoned = true;
    work.catch(() => {});
  }
}

async function settleLoop(
  before: ReturnType<typeof currentControl>,
  method: string,
  call: Call,
  assertActive: () => void,
  requestId: string,
  started: number,
) {
  const initial = currentControl();
  if (!initial) return { status: 'unavailable' };
  let selectedPopup = false;
  let last = '',
    quietSince = started;
  // Brief grace for delayed redirects/popups; no invented URL or mandatory
  // navigation. An unchanged loaded page is a valid in-page interaction.
  const grace = ['click', 'click-and-copy', 'keypress', 'check', 'select', 'hover'].includes(method)
    ? 650
    : 250;
  const getTab = (id: number) => withDeadline(chrome.tabs.get(id), TAB_LOOKUP_LIMIT_MS, 'tabs.get');
  while (Date.now() - started < 8000) {
    assertActive();
    await drainWithin(flushTaskPopups(), POPUP_FLUSH_LIMIT_MS);
    assertActive();
    const control = currentControl();
    if (!control || control.sessionId !== initial.sessionId)
      throw Object.assign(new Error('Task stopped'), { code: 'STOPPED' });
    if (before && !selectedPopup && ['click', 'click-and-copy', 'keypress'].includes(method)) {
      const added = control.tabIds.filter((id) => !before.tabIds.includes(id));
      const candidates = (
        await Promise.all(added.map((id) => getTab(id).catch(() => null)))
      ).filter(
        (tab) =>
          tab && taskPopupOpener(tab.id!) === before.tabId && tab.url && tab.url !== 'about:blank',
      );
      assertActive();
      if (candidates.length > 1)
        return {
          status: 'multiple-new-tabs',
          note: 'Choose an observed task tab; no popup was selected automatically.',
        };
      if (candidates.length === 1) {
        await call('switch-tab', { tabId: candidates[0]!.id }, `${requestId}:popup`);
        selectedPopup = true;
        quietSince = Date.now();
      }
    }
    assertActive();
    const tab = await getTab(currentControl()!.tabId).catch((error) => {
      if (error instanceof DeadlineExceeded) return null;
      throw error;
    });
    assertActive();
    if (!tab) {
      // Lookup wedged: keep polling within budget; the hard race caps the total.
      await delay(100);
      continue;
    }
    const state = JSON.stringify([
      tab.id,
      tab.url,
      tab.pendingUrl,
      tab.status,
      browserPageVersion(),
    ]);
    if (state !== last) {
      last = state;
      quietSince = Date.now();
    }
    if (
      tab.status === 'complete' &&
      !tab.pendingUrl &&
      Date.now() - started >= grace &&
      Date.now() - quietSince >= 200
    )
      return {
        status: 'ready',
        tabId: tab.id,
        url: tab.url,
        selectedPopup,
        durationMs: Date.now() - started,
      };
    await delay(100);
  }
  return settleLoading(started);
}
