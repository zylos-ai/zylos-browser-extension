import { exportSpreadsheet } from './task-download';
import { sensitiveAuth } from '../sensitive-auth';
import { PageActions, type ElementRef, type Target } from './page-actions';
import {
  diagnosticSend,
  diagnosticAttach,
  diagnosticDetach,
  recordDebuggerEvent,
  setDiagnosticTarget,
  refreshCdpDiagnostics,
  recordControlDiagnostic,
  recordGroupDiagnostic,
} from './cdp-diagnostics';
import { NetworkActivity, waitForStablePage } from './page-stability';
import {
  NetworkObservation,
  pageOrigin,
  NETWORK_BODY_BUFFERS,
  NETWORK_TIMING_BUFFERS,
} from './network-observation';
import {
  frameEvent,
  frameSessions,
  enableFrames,
  clearFrameSessions,
  assertInputFrames,
  collectFrames,
  frameAllowed,
} from './frames';
import {
  isSiteUrlBlocked as isBlockedUrl,
  siteAccessMode,
  siteAccessRevision,
  assertSiteAction,
  recordSiteAccess,
} from '../site-access';
import { cursorExpression } from './cursor';
import { cleanupTask, closeBrowserTab, recordTask } from './task-lifecycle';
import { DeadlineExceeded, drainWithin, withDeadline } from '../deadline';
import { PointerMotion } from './pointer-motion';
import { assertPointPermissions, hitTestPoint } from './point-permissions';
import type { Command } from '../commands';
import type { CdpResults, Cursor, GrantedTab, Point, Scope } from './types';
import {
  canReadPage,
  assertPageDocument,
  getPageDocument,
  type PageDocument,
} from '../page-reader';
import { recoveryFrameScript, type RecoveryFrameInspection } from './recovery-frames';
import { screenshotAttachment } from '../attachments';
import { translate, workerLocale } from '../i18n';
import { recordDiagnostic, type DiagnosticReason } from '../diagnostics';
import { safeError, type DiagnosticEvent } from '../diagnostics-schema';
import { markInputRecovery, markRecoveredWithoutInput } from './input-checkpoint';
type DiagnosticCode = NonNullable<DiagnosticEvent['code']>;
import {
  CONTROL_RECOVERY_WINDOW_MS,
  CONTROL_RECOVERY_ATTEMPT_MS,
  recoveryBudgetAvailable,
  type ControlRecovery,
  type RecoveryOutcome,
} from '../control-loss';

let grant: GrantedTab | null = null;
const pointerMotion = new PointerMotion();
let cursor: Cursor | null = null;
// Tabs where Chrome may still hold *our* debugger session: added on attach,
// removed only on a confirmed detach or onDetach. A detach abandoned after a
// timeout can leave Chrome attached while our state says detached.
const ownedAttachments = new Set<number>();
const alreadyAttached = (error: unknown) =>
  /already attached/i.test(String((error as { message?: string })?.message ?? error));
// Chrome refuses chrome.debugger on a tab that embeds another extension's page
// (for example the Surfingkeys frontend iframe), and detaches with target_closed
// when such a frame appears later. No CDP filter avoids this; only the frame can go.
export const foreignExtensionFrameRefusal = (error: unknown) =>
  /chrome-extension:\/\/ URL of different extension/i.test(
    String((error as { message?: string })?.message ?? error),
  );
export const FOREIGN_FRAME_MESSAGE =
  'Chrome refused browser control because another extension (for example Surfingkeys) has embedded its own page in this tab. Disable that extension on this site, or during recovery inspect and explicitly select its iframe for removal.';
async function attachTab(target: { tabId: number }) {
  try {
    try {
      await diagnosticAttach(target, '1.3');
    } catch (error) {
      // Never fight a genuinely foreign debugger; only reclaim our own stale session.
      if (!alreadyAttached(error) || !ownedAttachments.has(target.tabId)) throw error;
      await diagnosticDetach(target).catch(() => {});
      await diagnosticAttach(target, '1.3');
    }
  } catch (error) {
    if (!foreignExtensionFrameRefusal(error)) throw error;
    throw Object.assign(new Error(FOREIGN_FRAME_MESSAGE), {
      code: 'FOREIGN_FRAME_PRESENT',
      cause: error,
    });
  }
  ownedAttachments.add(target.tabId);
}
async function detachTab(target: { tabId: number }) {
  await diagnosticDetach(target);
  ownedAttachments.delete(target.tabId);
}
let control: Scope | null = null;
let parked = false;
let pauseTimer: ReturnType<typeof setTimeout> | undefined;
let attachmentQueue: Promise<unknown> = Promise.resolve();
let consentRevision = 0;
let operationRevision = 0;
let lossRevision = 0;
let grantedDocument: PageDocument | undefined;
type RecoveryLease = ControlRecovery & {
  session: Scope;
  url: string;
  tabId: number;
  consent: number;
  attempted: boolean;
  terminalOutcome?: RecoveryOutcome;
  timer: ReturnType<typeof setTimeout>;
  document?: PageDocument;
  inspectionWork?: Promise<RecoveryFrameInspection>;
  // Candidate ID -> inspected document. Child documents descend from `document`.
  candidateDocuments?: Map<string, RecoveryDocument>;
  // Refs from before the detach; only an automatic recovery may rebind them.
  refs?: Map<string, ElementRef>;
  automaticTried?: boolean;
  // Another extension's frame was embedded when Chrome closed the debugger. Such
  // overlays (for example a password manager's inline menu) often dismiss the
  // page's own dialog, so a recovery reports that the page may have changed.
  foreignFrame?: boolean;
  removal?: {
    automatic: boolean;
    nonce: string;
    deadline: number;
    expected: Map<string, RecoveryDocument>;
    authorized: Set<string>;
  };
};
type RecoveryDocument = { documentId: string; frameId: number; url: string };
// Bounds the child documents injected during one inspection.
const RECOVERY_CHILD_DOCUMENTS = 24;
// Automatic reattachment waits for transient foreign UI to leave, then tries once.
const AUTO_RECOVERY_SETTLE_MS = 150;
const AUTO_RECOVERY_WAIT_MS = 5_000;
const AUTO_RECOVERY_TASK_LIMIT = 6;
const AUTO_RECOVERY_BURST_LIMIT = 3;
const AUTO_RECOVERY_BURST_MS = 30_000;
const autoRecoveryAttempts = new WeakMap<Scope, number[]>();
let recoveredRefs: Map<string, ElementRef> | undefined;
let recovery: RecoveryLease | undefined;
// #53: Chrome can close the debugger session of a task tab it just created with
// target_closed (for example when another extension embeds its frame while the
// first page loads). No browser operation has run on that tab yet, so until the
// first one does, the extension reattaches by itself a bounded number of times
// instead of releasing control. The start window is bounded in time as well.
export const TASK_START_REATTACH_WINDOW_MS = 10_000;
export const TASK_START_REATTACH_DELAYS_MS: readonly number[] = [150, 500, 1_000];
let taskStart:
  | {
      session: Scope;
      until: number;
      attempts: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  | undefined;
// The tab syncTarget attached but has not granted yet: a detach in that window
// arrives before `grant` is set and must not be mistaken for an unrelated tab.
let attaching: { tabId: number; detached?: string; handled?: boolean } | undefined;
function endTaskStartWindow() {
  if (taskStart) clearTimeout(taskStart.timer);
  taskStart = undefined;
}
/** True when the start window covers this session and schedules another attach. */
function retryTaskStartAttach(session: Scope, cause: 'target_closed' | 'foreign_frame') {
  const start = taskStart;
  if (
    !start ||
    start.session !== session ||
    control !== session ||
    recovery ||
    parked ||
    Date.now() >= start.until ||
    start.attempts >= TASK_START_REATTACH_DELAYS_MS.length
  ) {
    if (start?.session === session) endTaskStartWindow();
    return false;
  }
  const delay = TASK_START_REATTACH_DELAYS_MS[start.attempts++]!;
  recordDiagnostic('operation-result', undefined, {
    source: 'executor',
    method: 'recover-control',
    status: 'error',
    code: cause === 'foreign_frame' ? 'FOREIGN_FRAME_PRESENT' : 'RECOVERY_ATTACH_FAILED',
    count: start.attempts,
  });
  clearTimeout(start.timer);
  start.timer = setTimeout(() => {
    if (taskStart !== start || control !== session || recovery || parked) return;
    recordDiagnostic('operation-start', undefined, {
      source: 'executor',
      method: 'recover-control',
    });
    void syncTarget().then(
      () => {
        if (grant && control === session)
          recordDiagnostic('operation-result', undefined, {
            source: 'executor',
            method: 'recover-control',
            status: 'success',
          });
      },
      (error) => {
        if (control !== session || recovery) return;
        void release(true, false, 'target_refresh_failed').catch(() => {});
      },
    );
  }, delay);
  return true;
}
let initializingFrames: { tabId: number; valid: () => boolean } | undefined;
const recoveryAttempts = new WeakMap<Scope, number[]>();
// An unconfirmed late detach must not let a later task inherit the old debugger.
const blockedAttachments = new Set<number>();
let recoveryHooks:
  | {
      enabled: () => boolean;
      frameSelectionEnabled?: () => boolean;
      closedShadowEnabled?: () => boolean;
      childFramesEnabled?: () => boolean;
      automaticEnabled?: () => boolean;
      automaticRemovalEnabled?: () => boolean;
      onSuspended: (value: ControlRecovery) => void;
      onRevoked: (outcome: RecoveryOutcome) => void;
    }
  | undefined;
export function configureControlRecovery(hooks: typeof recoveryHooks) {
  recoveryHooks = hooks;
}
export const currentControlRecovery = (): ControlRecovery | undefined =>
  recovery && {
    recoveryId: recovery.recoveryId,
    expiresAt: recovery.expiresAt,
    reason: recovery.reason,
    cause: recovery.cause,
    ...(recovery.frameSelection ? { frameSelection: true as const } : {}),
    ...(recovery.inspection ? { inspection: recovery.inspection } : {}),
    ...(recovery.removalReceipt ? { removalReceipt: recovery.removalReceipt } : {}),
  };
export function revokeAutomaticRemoval() {
  if (recovery?.removal?.automatic) abortControlRecovery('revoked');
}
export function abortControlRecovery(outcome: RecoveryOutcome = 'revoked') {
  if (recovery) {
    recovery.terminalOutcome = outcome;
    void release(true, false, 'target_unavailable').catch(() => {});
  }
}
/**
 * Suspends control into a recovery lease. `refused` is a tab whose first attach
 * Chrome refused because a foreign extension frame is embedded: there is no grant
 * yet, but the same inspected-removal consent path applies.
 */
function suspendControl(refused?: {
  id: number;
  url: string;
  document?: PageDocument;
  foreignFrame?: boolean;
}) {
  const target = refused ?? grant;
  if (
    !control ||
    !target ||
    (refused && (grant || recovery)) ||
    !recoveryBudgetAvailable(recoveryAttempts.get(control) ?? []) ||
    !recoveryHooks?.enabled()
  )
    return false;
  const document = refused ? refused.document : grantedDocument;
  const lease: RecoveryLease = {
    recoveryId: crypto.randomUUID(),
    expiresAt: Date.now() + CONTROL_RECOVERY_WINDOW_MS,
    reason: 'target_closed',
    cause: 'unknown',
    session: control,
    url: target.url,
    tabId: target.id,
    consent: consentRevision,
    attempted: false,
    ...(refused && refused.foreignFrame !== false ? { foreignFrame: true } : {}),
    timer: undefined as unknown as ReturnType<typeof setTimeout>,
    ...(recoveryHooks?.frameSelectionEnabled?.() &&
    document?.tabId === target.id &&
    document.url === target.url
      ? { document, frameSelection: true as const }
      : {}),
  };
  lease.refs = new Map(refs);
  recovery = lease;
  clearNetworkObservation();
  grant = null;
  cursor = null;
  parked = true;
  lossRevision++;
  operationRevision++;
  clearFrameSessions();
  invalidate('debugger_detach');
  lease.timer = setTimeout(() => {
    if (recovery === lease) abortControlRecovery('expired');
  }, CONTROL_RECOVERY_WINDOW_MS);
  publish();
  recoveryHooks?.onSuspended(currentControlRecovery()!);
  return true;
}
/** Another extension's document in the tab, read from frame URLs only (no content). */
export async function foreignExtensionFramePresent(tabId: number) {
  try {
    const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
    return frames.some((frame) => {
      const match = /^chrome-extension:\/\/([^/]+)/.exec(frame.url);
      return !!match && match[1] !== chrome.runtime.id;
    });
  } catch {
    return false;
  }
}
async function noteForeignFrameDetach(lease: RecoveryLease) {
  if (!(await foreignExtensionFramePresent(lease.tabId)) || recovery !== lease) return;
  lease.foreignFrame = true;
  recordDiagnostic('detach', 'target_closed', {
    source: 'executor',
    level: 'warn',
    code: 'FOREIGN_FRAME_PRESENT',
  });
}
export const PAGE_STATE_NOTE =
  "Another extension's frame (for example a password manager's inline menu) interrupted control. It may have closed a dialog or changed the page. Check the fresh observation before continuing; do not assume the previous plan still applies.";
export const controlLossRevision = () => lossRevision;

/**
 * Why control last ended, reported to the agent with `agent-turn-end`.
 * `user_stop` is reported by the panel itself; the executor never infers it.
 */
export type ControlEndReason =
  | 'target_closed'
  | 'canceled_by_user'
  | 'recovery_expired'
  | 'recovery_failed'
  | 'foreign_frame'
  | 'tab_closed'
  | 'tab_moved'
  | 'other';
let endReason: ControlEndReason | undefined;
let detachReason: 'target_closed' | 'canceled_by_user' | 'foreign_frame' | undefined;
/** The cause of the most recent involuntary release, if any. */
export const lastControlEndReason = () => endReason;
// Releases that hand still-open task tabs back instead of closing them:
// involuntary control loss must never destroy the user's page. A user Stop
// (panel_stop/command_stop), a normal agent finish and a replaced task keep
// the 0.18.0 rules and close agent-owned temporary pages (owner decision, #37).
const KEEP_TABS_ON_RELEASE: readonly DiagnosticReason[] = [
  'debugger_detach',
  'target_unavailable',
  'target_refresh_failed',
  'tab_scope_changed',
  'tab_lost',
  'window_closed',
  'pause_timeout',
  'consent_changed',
  'config_disabled',
];
function controlEndReason(
  reason: DiagnosticReason,
  suspended: RecoveryLease | undefined,
): ControlEndReason {
  // The concrete release cause wins over an open recovery lease: closing or
  // moving the tab while recoverable is still a closed/moved tab.
  if (reason === 'tab_lost' || reason === 'window_closed') return 'tab_closed';
  if (reason === 'tab_scope_changed') return 'tab_moved';
  // `foreignFrame` is shared with the detach-time probe (#30): attach refusal
  // and a target_closed detach with another extension's frame both set it.
  if (suspended?.foreignFrame) return 'foreign_frame';
  if (suspended)
    return suspended.terminalOutcome === 'expired' ? 'recovery_expired' : 'recovery_failed';
  if (reason === 'debugger_detach') return detachReason ?? 'target_closed';
  // A target that Chrome closed while it was being (re)attached (#53).
  if (reason === 'target_refresh_failed' && detachReason) return detachReason;
  return 'other';
}
const refs = new Map<string, ElementRef>();
const networkActivity = new NetworkActivity();
let networkAllowed = false;
let networkRevision = 0;
let networkObservation: NetworkObservation | undefined;
let networkTimer: ReturnType<typeof setTimeout> | undefined;

function clearNetworkObservation() {
  networkRevision++;
  const previous = networkObservation;
  networkObservation = undefined;
  clearTimeout(networkTimer);
  return previous;
}

export function stopNetworkObservation() {
  const previous = clearNetworkObservation();
  if (!previous) return;
  publish();
  void serial(async () => {
    if (!networkObservation && grant?.id === previous.tabId)
      await diagnosticSend({ tabId: previous.tabId }, 'Network.enable', NETWORK_TIMING_BUFFERS);
  }).catch(() => {});
}

export function setNetworkObservationAllowed(enabled: boolean) {
  networkAllowed = enabled;
  if (!enabled) stopNetworkObservation();
}

function activeNetworkObservation() {
  const observation = networkObservation;
  if (
    observation &&
    (!networkAllowed ||
      observation.expiresAt <= Date.now() ||
      grant?.id !== observation.tabId ||
      control?.tabId !== observation.tabId ||
      pageOrigin(grant.url) !== observation.origin ||
      siteAccessRevision() !== observation.siteRevision ||
      siteAccessMode(grant.url) !== 'interactive')
  ) {
    stopNetworkObservation();
    return;
  }
  return observation;
}

export const networkObservationRevision = () => networkRevision;

export function networkObservationState() {
  const observation = networkObservation;
  return observation && { origin: observation.origin, expiresAt: observation.expiresAt };
}
let pendingScroll: Target | undefined;
let dialog: {
  tabId: number;
  sessionId?: string;
  type: string;
  message: string;
  defaultPrompt: string;
} | null = null;
let dragData: unknown = null;
let popupQueue: Promise<unknown> = Promise.resolve();
const newPopups: number[] = [];
const popupSources = new Map<number, { sessionId: string; opener: number }>();
export const taskPopupOpener = (id: number) =>
  popupSources.get(id)?.sessionId === control?.sessionId ? popupSources.get(id)?.opener : undefined;

let generation = 0;
// Track navigation separately from ref invalidation and debugger attachment.
let navigationRevision = 0;
export const diagnosticNavigationRevision = () => navigationRevision;
let changed: (tab: GrantedTab | null) => void = () => {};
function fail(code: string, message = code): never {
  if (code === 'STOPPED')
    recordDiagnostic('stopped', 'other', { source: 'executor', level: 'warn' });
  throw Object.assign(new Error(message), { code });
}
function stopped(reason: DiagnosticReason): never {
  recordDiagnostic('stopped', reason, { source: 'executor', level: 'warn' });
  throw Object.assign(new Error('STOPPED'), { code: 'STOPPED' });
}
/**
 * Read-only check for a pending in-page confirmation (#79): is the refused field
 * still on the page and rendered? 'lost' means control of the tab is gone.
 * Works for fields in frames through their CDP session. Sends no input.
 */
export async function sensitiveTargetState(target: {
  tabId: number;
  backendNodeId: number;
  sessionId?: string;
}): Promise<'present' | 'gone' | 'lost'> {
  if (!control || control.tabId !== target.tabId || recovery) return 'lost';
  if (target.sessionId && frameSessions().get(target.sessionId)?.tabId !== target.tabId)
    return 'gone';
  const debuggee = {
    tabId: target.tabId,
    ...(target.sessionId ? { sessionId: target.sessionId } : {}),
  };
  let objectId: string | undefined;
  // Periodic validation and the owner's answer can check the same field at
  // once. Each check must release only its own remote objects.
  const objectGroup = `coco-sensitive-check-${crypto.randomUUID()}`;
  try {
    const resolved = await diagnosticSend(debuggee, 'DOM.resolveNode', {
      backendNodeId: target.backendNodeId,
      objectGroup,
    });
    objectId = resolved?.object?.objectId;
    if (!objectId) return 'gone';
    const shown = await diagnosticSend(debuggee, 'Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        if (!this.isConnected || this.getClientRects().length === 0) return false;
        const style = getComputedStyle(this);
        return style.visibility !== 'hidden' && style.display !== 'none';
      }`,
    });
    return shown?.result?.value === true ? 'present' : 'gone';
  } catch {
    // Node no longer resolvable (removed, document replaced) or session gone.
    return control && control.tabId === target.tabId ? 'gone' : 'lost';
  } finally {
    if (objectId)
      void diagnosticSend(debuggee, 'Runtime.releaseObjectGroup', {
        objectGroup,
      }).catch(() => {});
  }
}
export const currentGrant = () => (control && grant ? { ...grant } : null);
export const currentControl = () => (control ? { ...control, tabIds: [...control.tabIds] } : null);
export const matchesCurrentControlScope = (scope: object) =>
  control === scope && !!grant && !recovery;
export const browserPageVersion = () =>
  `${control?.sessionId}:${control?.tabId}:${navigationRevision}`;
/**
 * Each awaited step of popup adoption is bounded so a hung Chrome call cannot
 * wedge popupQueue (and every flush/tabs/wait behind it). OPENM-1425.
 */
export const POPUP_STEP_LIMIT_MS = 3_000;
const step = <T>(work: Promise<T>, label: string) =>
  withDeadline(work, POPUP_STEP_LIMIT_MS, `popup ${label}`);
/** Resolves when queued popup adoption drains; callers bound how long they wait. */
export const flushTaskPopups = () => popupQueue;
export const onState = (fn: typeof changed) => {
  changed = fn;
};
function invalidate(reason: DiagnosticReason = 'other') {
  recordDiagnostic('invalidate', reason, { source: 'executor', level: 'debug' });
  generation++;
  refs.clear();
  recoveredRefs = undefined;
  pendingScroll = undefined;
  pointerMotion.reset();
}
function allowed(url?: string) {
  try {
    const u = new URL(url || '');
    return (
      ['http:', 'https:'].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      !['chromewebstore.google.com', 'chrome.google.com'].includes(u.hostname)
    );
  } catch {
    return false;
  }
}
const publish = () => {
  refreshCdpDiagnostics();
  changed(currentGrant());
};
const inScope = (tab: chrome.tabs.Tab, session: Scope | null) =>
  !!session &&
  tab.windowId === session.windowId &&
  !tab.incognito &&
  tab.id !== undefined &&
  session.tabIds.includes(tab.id) &&
  (tab.id === session.borrowedTabId ||
    (session.groupId !== null && tab.groupId === session.groupId));
let groupUpdates: Promise<unknown> = Promise.resolve();
const missingGroup = (error: unknown) =>
  error instanceof Error && /^No (?:tab )?group with id:/.test(error.message);
function forgetGroup(session: Scope, groupId: number) {
  if (control !== session || session.groupId !== groupId) return;
  recordGroupDiagnostic('removed');
  session.groupId = null;
  // A deliberate close of the last task tab releases control after its receipt.
  if (!session.tabIds.length) return;
  if (session.tabId !== session.borrowedTabId) {
    void release(true, false, 'tab_scope_changed').catch(() => {});
    return;
  }
  session.tabIds = session.tabIds.filter((id) => id === session.borrowedTabId);
  publish();
}
function markTask(session: Scope, phase: Scope['phase']) {
  if (control === session) {
    session.phase = phase;
    publish();
  }
  const next = groupUpdates
    .catch(() => {})
    .then(async () => {
      if (control !== session || session.groupId === null) return;
      const groupId = session.groupId;
      try {
        await chrome.tabGroups.update(groupId, {
          color: phase === 'ready' ? 'green' : 'grey',
          title: 'zylos',
        });
      } catch (error) {
        recordGroupDiagnostic('presentation-failed');
        if (chrome.tabGroups.get) {
          try {
            await chrome.tabGroups.get(groupId);
          } catch (lookupError) {
            if (missingGroup(lookupError)) forgetGroup(session, groupId);
          }
        } else if (missingGroup(error)) forgetGroup(session, groupId);
      }
    });
  groupUpdates = next.catch(() => {});
  return next;
}
const inspectable = (tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number; url: string } =>
  typeof tab.id === 'number' && allowed(tab.url) && (!tab.pendingUrl || allowed(tab.pendingUrl));
const manageable = (tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number; url: string } =>
  !tab.incognito && inspectable(tab);

async function findBrowserTab(tabId: number) {
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  const tab = tabs.find((candidate) => candidate.id === tabId);
  if (!tab || !manageable(tab)) fail('TAB_NOT_GRANTED', 'This tab is no longer available');
  return tab;
}
// A Chrome debugger call that never settles must not hold the attachment queue
// forever: the waiter times out, the target is dropped and the next operation
// re-attaches cleanly.
export const ATTACHMENT_TIMEOUT_MS = 30_000;
function serial<T>(fn: () => Promise<T>, timeoutMs = ATTACHMENT_TIMEOUT_MS): Promise<T> {
  const next = attachmentQueue
    .catch(() => {})
    .then(() => {
      if (!Number.isFinite(timeoutMs)) return fn();
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abandonTarget();
            reject(
              Object.assign(new Error('Browser debugger attachment did not respond'), {
                code: 'OPERATION_TIMEOUT',
              }),
            );
          }, timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
    });
  attachmentQueue = next.catch(() => {});
  return next;
}
/** Drops the debugger target after a hung operation so the next one starts clean. */
export function abandonTarget() {
  // The page may be hung: do not wait on in-page cursor cleanup before the
  // browser-side detach (that wait is what left Chrome attached in #29).
  cursor = null;
  if (!grant) return invalidate('other');
  void detachCurrent().catch(() => {});
}

async function groupOwnedTab(session: Scope, tabId: number) {
  if (recovery) fail('CONTROL_SUSPENDED');
  if (control !== session) stopped('control_changed');
  if (session.groupId !== null && chrome.tabGroups.get) {
    const oldGroup = session.groupId;
    try {
      await chrome.tabGroups.get(oldGroup);
    } catch (error) {
      if (!missingGroup(error)) throw error;
      forgetGroup(session, oldGroup);
    }
    if (control !== session) stopped('control_changed');
  }
  if (recovery) fail('CONTROL_SUSPENDED');
  const groupId = await chrome.tabs.group({
    tabIds: [tabId],
    ...(session.groupId === null
      ? { createProperties: { windowId: session.windowId } }
      : { groupId: session.groupId }),
  });
  if (control !== session) stopped('control_changed');
  session.groupId = groupId;
  await recordTask(session.sessionId, session.windowId, groupId, tabId, true);
}

/** Borrow the page attached to a user message; never navigate, regroup or own it. */
export async function useExistingTab(
  expected: { tabId: number; windowId: number; url: string; documentId?: string },
  assertActive: () => void,
) {
  if (recovery) fail('CONTROL_SUSPENDED');
  // Taking over the start tab is the task's first operation (#53).
  if (taskStart?.session === control) endTaskStartWindow();
  endReason = undefined; // Never carry a previous task's cause into this one.
  const tab = await chrome.tabs.get(expected.tabId).catch(() => null);
  assertActive();
  // One code, distinct reasons: the Agent reports which one instead of guessing.
  if (!tab) fail('TAB_NOT_GRANTED', 'The shared page was closed; do not reopen it');
  if (tab.windowId !== expected.windowId)
    fail('TAB_NOT_GRANTED', 'The shared page moved to another window; do not follow it');
  if (!canReadPage(tab)) fail('TAB_NOT_GRANTED', 'The shared page is restricted or unavailable');
  assertSiteAction(tab.url, 'use-current-tab');
  await recordSiteAccess(tab.url!, 'use-current-tab', true);
  assertActive();
  if (tab.url !== expected.url)
    fail('PAGE_CHANGED', 'The shared page navigated; ask for a new message from the current page');
  if (expected.documentId)
    await assertPageDocument({ ...expected, documentId: expected.documentId });
  assertActive();
  if (!inScope(tab, control)) {
    // Changing targets hands previous results back instead of closing them.
    const finishing = completeTask();
    const revision = consentRevision;
    await finishing;
    assertActive();
    if (revision !== consentRevision) stopped('consent_changed');
    const session: Scope = {
      scope: 'task',
      phase: 'ready',
      windowId: tab.windowId,
      sessionId: crypto.randomUUID(),
      groupId: null,
      borrowedTabId: expected.tabId,
      tabId: expected.tabId,
      tabIds: [expected.tabId],
    };
    await recordTask(session.sessionId, session.windowId, null, expected.tabId, false);
    if (revision !== consentRevision) {
      await cleanupTask(session.sessionId).catch(() => {});
      stopped('consent_changed');
    }
    assertActive();
    control = session;
  }
  const session = control!;
  session.tabId = expected.tabId;
  parked = false;
  try {
    await syncTarget();
    assertActive();
    if (control !== session) stopped('control_changed');
    if (grant?.id !== expected.tabId) stopped('grant_changed');
    if (expected.documentId)
      await assertPageDocument({ ...expected, documentId: expected.documentId });
    assertActive();
    if (control !== session) stopped('control_changed');
    const fresh = await chrome.tabs.get(expected.tabId);
    if (control !== session) stopped('control_changed');
    if (!inScope(fresh, session)) stopped('tab_scope_changed');
    if (!canReadPage(fresh) || fresh.url !== expected.url) fail('PAGE_CHANGED');
    await markTask(session, 'ready');
    assertActive();
    if (control !== session) stopped('control_changed');
    return {
      selected: true,
      tabId: expected.tabId,
      url: expected.url,
      borrowed: session.borrowedTabId === expected.tabId,
    };
  } catch (error) {
    // A suspended lease is ended by its own recovery decision, expiry or Stop.
    if (control === session && !recovery) await completeTask().catch(() => {});
    throw error;
  }
}
async function detachCurrent(strict = false) {
  grantedDocument = undefined;
  networkActivity.clear();
  clearNetworkObservation();
  const old = grant;
  clearFrameSessions();
  dialog = null;
  dragData = null;
  grant = null;
  invalidate('target_detach');
  publish();
  await clearCursor();
  if (old) {
    try {
      await detachTab({ tabId: old.id });
    } catch {
      if (strict) {
        const targets = await chrome.debugger.getTargets().catch(() => null);
        if (targets && !targets.some((target) => target.tabId === old.id && target.attached))
          return;
        // Keep the target for an explicit cleanup retry; do not claim detach succeeded.
        grant = old;
        publish();
        fail('DEBUGGER_DETACH_FAILED', '未能释放浏览器调试连接，请停止控制后重试回复');
      }
    }
  }
}
async function clearCursor() {
  const previous = cursor;
  cursor = null;
  if (!previous) return;
  await diagnosticSend({ tabId: previous.tabId }, 'Runtime.evaluate', {
    contextId: previous.contextId,
    expression: cursorExpression({ action: 'remove', owner: previous.owner }),
    returnByValue: true,
    timeout: 500,
  }).catch(() => {});
}
export async function release(cleanup = true, strict = false, reason: DiagnosticReason = 'other') {
  const suspended = recovery;
  recovery = undefined;
  if (suspended?.document && suspended.frameSelection) {
    const documentIds = new Set([
      suspended.document.documentId,
      ...[...(suspended.candidateDocuments?.values() ?? [])].map((item) => item.documentId),
    ]);
    for (const documentId of documentIds)
      void chrome.scripting
        .executeScript({
          target: { tabId: suspended.tabId, documentIds: [documentId] },
          world: 'ISOLATED',
          func: recoveryFrameScript,
          args: [
            {
              action: 'revoke',
              recoveryId: suspended.recoveryId,
              expiresAt: 0,
              ownId: chrome.runtime.id,
              url: suspended.url,
            },
          ],
        })
        .catch(() => {});
  }
  if (suspended) clearTimeout(suspended.timer);
  endTaskStartWindow();
  attaching = undefined;
  recordControlDiagnostic(reason);
  recordDiagnostic('release', reason, { source: 'executor' });
  clearTimeout(pauseTimer);

  const previous = control;
  if (previous) {
    endReason = controlEndReason(reason, suspended);
    detachReason = undefined;
  }
  if (
    previous &&
    [
      'debugger_detach',
      'target_unavailable',
      'target_refresh_failed',
      'tab_scope_changed',
      'tab_lost',
      'window_closed',
      'pause_timeout',
      'panel_stop',
      'config_disabled',
      'command_stop',
    ].includes(reason)
  )
    lossRevision++;
  // Revoke synchronously: queued or in-flight attachments cannot revive consent.
  control = null;
  initializingFrames = undefined;
  clearFrameSessions();
  newPopups.length = 0;
  popupSources.clear();
  parked = true;
  consentRevision++;
  operationRevision++;
  invalidate('release');
  publish();
  if (suspended) recoveryHooks?.onRevoked(suspended.terminalOutcome ?? 'revoked');
  try {
    await serial(() => detachCurrent(strict));
    // Closing temporary tabs / ungrouping retained pages removes an empty group.
    if (previous && cleanup)
      await cleanupTask(
        previous.sessionId,
        KEEP_TABS_ON_RELEASE.includes(reason) ? previous.tabIds : [],
      ).catch(() => {});
  } finally {
    if (!control) await chrome.action.setBadgeText({ text: '' });
    publish();
  }
}

/** A final answer hands the open pages back to the owner and ends browser control. */
export async function completeTask() {
  const previous = currentControl();
  // Revoke immediately, including a task that is still being created.
  const releasing = release(false, true, 'task_complete');
  // Persist retained tabs even if debugger detachment fails, so recovery cannot close them.
  await Promise.all([
    releasing,
    previous ? cleanupTask(previous.sessionId, previous.tabIds) : Promise.resolve(),
  ]);
}
// The Remote dispatcher supplies a verified source window; every task gets a new tab.
export async function createTask(initial: {
  sourceTabId: number;
  windowId: number;
  url: string;
  taskId: string;
}) {
  if (recovery) fail('CONTROL_SUSPENDED');
  endReason = undefined; // Never carry a previous task's cause into this one.
  if (!allowed(initial.url)) fail('INVALID_URL');
  assertSiteAction(initial.url, 'open');
  await recordSiteAccess(initial.url, 'open', true);
  const releasing = release();
  const revision = consentRevision;
  await releasing;
  const source = await chrome.tabs.get(initial.sourceTabId);
  if (revision !== consentRevision) stopped('consent_changed');
  if (source.incognito) fail('UNSUPPORTED_WINDOW', '不支持无痕窗口');
  if (source.windowId !== initial.windowId) fail('INVALID_TASK_SOURCE');
  assertSiteAction(initial.url, 'open');
  const taskId = initial.taskId;
  const tab = await chrome.tabs.create({
    windowId: source.windowId,
    index: source.index + 1,
    openerTabId: source.id,
    url: initial.url,
    active: true,
  });
  if (tab.id === undefined) fail('TAB_UNAVAILABLE');
  try {
    await recordTask(taskId, tab.windowId, null, tab.id, true);
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw error;
  }
  if (revision !== consentRevision) {
    await cleanupTask(taskId).catch(() => {});
    stopped('consent_changed');
  }
  let groupId: number;
  try {
    groupId = await chrome.tabs.group({
      tabIds: [tab.id],
      createProperties: { windowId: tab.windowId },
    });
    await recordTask(taskId, tab.windowId, groupId, tab.id, true);
  } catch (error) {
    await cleanupTask(taskId).catch(() => {});
    throw error;
  }
  const session: Scope = {
    scope: 'task',
    phase: 'ready',
    windowId: tab.windowId,
    sessionId: taskId,
    groupId,
    tabId: tab.id,
    tabIds: [tab.id],
  };
  if (revision !== consentRevision) {
    await cleanupTask(taskId).catch(() => {});
    stopped('consent_changed');
  }
  control = session;
  parked = false;
  taskStart = { session, until: Date.now() + TASK_START_REATTACH_WINDOW_MS, attempts: 0 };
  publish();
  try {
    await markTask(session, 'ready');
    if (control !== session) stopped('control_changed');
    await chrome.action.setBadgeBackgroundColor({ color: '#326C53' });
    if (control !== session) stopped('control_changed');
    await chrome.action.setBadgeText({ text: translate(workerLocale(), 'browserBadge') });
    await syncTarget();
    if (control !== session) stopped('control_changed');
  } catch (error) {
    if (control === session) await release();
    throw error;
  }
  return currentGrant();
}
function syncTarget() {
  const session = control;
  return serial(async () => {
    if (!session || control !== session || parked || recovery) return;
    const targetId = session.tabId;
    const tab = await chrome.tabs.get(targetId).catch(() => null);
    if (control !== session || parked || session.tabId !== targetId) return;
    if (!tab || !inScope(tab, session)) {
      // No active-tab fallback. Closing/moving/ungrouping the task target revokes
      // control even while it was parked after finish.
      void release(true, false, 'target_unavailable');
      fail('TASK_TAB_UNAVAILABLE', '工作标签已关闭或移出任务组，请重新创建任务');
    }
    if (!inspectable(tab)) {
      await detachCurrent();
      return;
    }
    if (grant?.id === tab.id) {
      if (grant.url !== tab.url) {
        grant.url = tab.url;
        invalidate('navigation');
      }
      grant.title = (tab.title || '').slice(0, 500);
      if (recoveryHooks?.frameSelectionEnabled?.()) {
        const document = await getPageDocument(tab).catch(() => undefined);
        if (control !== session || parked || session.tabId !== targetId) return;
        grantedDocument = document;
      }
      publish();
      return;
    }
    await detachCurrent();
    if (control !== session || parked || session.tabId !== targetId) return;
    if (blockedAttachments.has(tab.id)) fail('DEBUGGER_DETACH_FAILED');
    try {
      await attachTab({ tabId: tab.id });
    } catch (error) {
      if ((error as { code?: string }).code !== 'FOREIGN_FRAME_PRESENT') throw error;
      // Nothing was attached. Offer the same recovery (inspect, then explicit removal)
      // as a later foreign-frame detach, instead of ending the task.
      const document = recoveryHooks?.frameSelectionEnabled?.()
        ? await getPageDocument(tab).catch(() => undefined)
        : undefined;
      if (
        control === session &&
        !parked &&
        session.tabId === targetId &&
        suspendControl({ id: tab.id, url: tab.url!, document })
      )
        fail('CONTROL_SUSPENDED', FOREIGN_FRAME_MESSAGE);
      // Without a task turn (agent start still waiting for its first page), wait
      // for a transient frame to go instead of ending the start (#53).
      if (
        control === session &&
        !parked &&
        session.tabId === targetId &&
        retryTaskStartAttach(session, 'foreign_frame')
      )
        return;
      // Whichever caller releases (retry timer or refreshTaskTarget) reports the
      // refusal as the cause, as lostWhileAttaching does for target_closed.
      if (control === session) detachReason = 'foreign_frame';
      throw error;
    }
    const pending: NonNullable<typeof attaching> = { tabId: tab.id };
    attaching = pending;
    try {
      if (control !== session || parked || session.tabId !== targetId) return;
      await diagnosticSend({ tabId: tab.id }, 'Page.enable');
      const fresh = await chrome.tabs.get(tab.id);
      if (
        control !== session ||
        session.tabId !== targetId ||
        parked ||
        !inScope(fresh, session) ||
        !inspectable(fresh)
      )
        return;
      grant = {
        id: fresh.id,
        windowId: fresh.windowId,
        url: fresh.url,
        title: (fresh.title || '').slice(0, 500),
      };
      if (recoveryHooks?.frameSelectionEnabled?.()) {
        const document = await getPageDocument(fresh).catch(() => undefined);
        if (control !== session || parked || session.tabId !== targetId) return;
        grantedDocument = document;
      }
      invalidate('target_attach');
      await enableFrames({ tabId: tab.id });
      // Keep the controlled renderer active without selecting the user's tab.
      await diagnosticSend({ tabId: tab.id }, 'Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
      if (pending.detached) throw new Error(`Debugger detached: ${pending.detached}`);
      if (grant?.id === tab.id) detachReason = undefined;
      publish();
    } catch (error) {
      // onDetach already moved control on (start reattach or recovery lease).
      if (pending.handled) {
        if ((recovery as RecoveryLease | undefined)?.session === session) fail('CONTROL_SUSPENDED');
        return;
      }
      if (!pending.detached) throw error;
      if (await lostWhileAttaching(session, targetId, tab, pending.detached)) return;
      throw error;
    } finally {
      if (attaching === pending) attaching = undefined;
      if (grant?.id !== tab.id) await detachTab({ tabId: tab.id }).catch(() => {});
    }
  });
}
/**
 * Chrome closed the debugger session after attach but before (or while) this
 * extension granted the tab, so onDetach could not match it to `grant` (#53).
 * Treat it like a detach of the granted tab: reattach during a task start, offer
 * recovery during a task, and otherwise report the real cause on release.
 * Returns true when another attach is scheduled and control is still held.
 */
async function lostWhileAttaching(
  session: Scope,
  targetId: number,
  tab: chrome.tabs.Tab & { id: number },
  reason: string,
) {
  if (grant?.id === tab.id) dropGrant();
  const current = () => control === session && !parked && session.tabId === targetId;
  if (!current()) return false;
  if (reason !== 'target_closed') {
    detachReason = reason === 'canceled_by_user' ? reason : 'target_closed';
    return false;
  }
  const document = recoveryHooks?.frameSelectionEnabled?.()
    ? await getPageDocument(tab).catch(() => undefined)
    : undefined;
  if (!current()) return false;
  // A task turn judges recovery exactly as for a detach after the grant.
  if (suspendControl({ id: tab.id, url: tab.url!, document, foreignFrame: false })) {
    void noteForeignFrameDetach(recovery!);
    fail('CONTROL_SUSPENDED');
  }
  if (retryTaskStartAttach(session, 'target_closed')) return true;
  detachReason = 'target_closed';
  return false;
}
/** Forget a tab whose debugger session Chrome already closed, without releasing control. */
function dropGrant() {
  cursor = null;
  grant = null;
  grantedDocument = undefined;
  dialog = null;
  networkActivity.clear();
  clearNetworkObservation();
  clearFrameSessions();
  invalidate('debugger_detach');
  publish();
}
function refreshTaskTarget() {
  void syncTarget().catch(() => {
    // A recovery lease ends through its own decision, expiry or Stop (#53).
    if (control && !recovery) void release(true, false, 'target_refresh_failed');
  });
}
export function initializeExecutor() {
  chrome.runtime?.onMessage?.addListener((message, sender, respond) => {
    if (message?.type !== 'recovery-frame-authorize') return;
    const lease = recovery;
    const removal = lease?.removal;
    const valid = () =>
      !!lease &&
      recovery === lease &&
      !!removal &&
      lease.removal === removal &&
      typeof sender.documentId === 'string' &&
      removal.expected.get(sender.documentId)?.frameId === sender.frameId &&
      removal.expected.get(sender.documentId)?.url === sender.url &&
      !removal.authorized.has(sender.documentId) &&
      recoveryHooks?.frameSelectionEnabled?.() === true &&
      recoveryHooks.enabled() &&
      (!removal.automatic || recoveryHooks.automaticRemovalEnabled?.() === true) &&
      control === lease.session &&
      consentRevision === lease.consent &&
      lease.attempted &&
      message.recoveryId === lease.recoveryId &&
      message.nonce === removal.nonce &&
      sender.id === chrome.runtime.id &&
      sender.tab?.id === lease.tabId &&
      Date.now() < Math.min(removal.deadline, lease.expiresAt);
    if (!valid()) {
      respond({ allowed: false });
      return false;
    }
    void (async () => {
      try {
        const tab = await chrome.tabs.get(lease!.tabId);
        if (!valid() || !inScope(tab, lease!.session)) return false;
        await assertPageDocument(lease!.document!);
        if (!valid()) return false;
        removal!.authorized.add(sender.documentId!);
        return true;
      } catch {
        return false;
      }
    })().then((allowed) => respond({ allowed }));
    return true;
  });
  chrome.permissions?.onRemoved?.addListener(() => {
    if (recovery) abortControlRecovery();
  });
  setDiagnosticTarget(() => ({
    tabId: control?.tabId,
    controlled: !!control,
    granted: !!grant,
    borrowed: !!control && control.borrowedTabId === control.tabId,
    revision: navigationRevision,
    groupReference: control && control.groupId !== null ? 'assigned' : 'none',
  }));
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId !== undefined) ownedAttachments.delete(source.tabId);
    recordDebuggerEvent('detach', source, reason);
    recordDiagnostic(
      'detach',
      reason === 'target_closed' || reason === 'canceled_by_user' ? reason : 'other',
      { source: 'executor', level: 'warn' },
    );
    if (recovery && source.tabId === recovery.tabId) {
      abortControlRecovery();
      return;
    }
    const childSession = !!(source as { sessionId?: string }).sessionId;
    const pending = !childSession && attaching?.tabId === source.tabId ? attaching : undefined;
    if (grant?.id !== source.tabId) {
      // Attached but not granted yet: syncTarget handles it when its next call fails.
      if (pending) pending.detached = reason;
      return;
    }
    if (!childSession && reason === 'target_closed' && control) {
      if (suspendControl()) {
        if (pending) pending.handled = true;
        void noteForeignFrameDetach(recovery!);
        return;
      }
      // No task turn can judge a recovery yet (an agent start is still waiting for
      // its first page): reattach instead of ending the start (#53).
      if (retryTaskStartAttach(control, 'target_closed')) {
        if (pending) pending.handled = true;
        dropGrant();
        return;
      }
    }

    cursor = null; // The visual's short TTL also cleans up after external detachment.
    clearNetworkObservation();
    grant = null;

    invalidate('debugger_detach');
    publish();
    detachReason = reason === 'canceled_by_user' ? reason : 'target_closed';
    void release(true, false, 'debugger_detach'); // Closing the task tab / Chrome Cancel / DevTools ends control.
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const initialization = initializingFrames;
    const duringRecovery =
      !!initialization && source.tabId === initialization.tabId && initialization.valid();
    if (source.tabId !== grant?.id && !duringRecovery) return;
    const childSource = source as { tabId: number; sessionId?: string };
    const session = control;
    const consent = consentRevision;
    const valid = () =>
      !!session &&
      control === session &&
      session.tabId === source.tabId &&
      consentRevision === consent &&
      (grant?.id === source.tabId ||
        (initializingFrames === initialization && !!initialization?.valid()));
    networkActivity.event(childSource.sessionId || '', method, params);
    frameEvent(childSource, method, params, valid);
    if (duringRecovery) return;
    if (!childSource.sessionId && method.startsWith('Network.'))
      activeNetworkObservation()?.event(method, params);
    if (method === 'Input.dragIntercepted') dragData = (params as { data: unknown }).data;
    if (method === 'Page.javascriptDialogOpening') {
      const p = params as { type: string; message: string; defaultPrompt?: string };
      dialog = {
        tabId: source.tabId!,
        sessionId: childSource.sessionId,
        type: p.type,
        message: p.message,
        defaultPrompt: p.defaultPrompt || '',
      };
      publish();
    }
    if (method === 'Page.javascriptDialogClosed') {
      dialog = null;
      publish();
    }
    if (childSource.sessionId) return;
    const frame = (params as { frame?: { parentId?: string; url: string } } | undefined)?.frame;
    if (grant && method === 'Page.frameNavigated' && frame && !frame.parentId) {
      grantedDocument = undefined;
      navigationRevision++;
      refreshCdpDiagnostics();
      cursor = null;
      invalidate('navigation');
      if (!allowed(frame.url)) refreshTaskTarget();
      else {
        grant.url = frame.url;
        activeNetworkObservation();
        changed(currentGrant());
      }
    }
    if (
      method === 'Runtime.executionContextsCleared' ||
      (method === 'Runtime.executionContextDestroyed' &&
        (params as { executionContextId?: number })?.executionContextId === cursor?.contextId)
    ) {
      cursor = null;
    }
  });
  chrome.tabs.onUpdated.addListener((id, info, tab) => {
    if (
      recovery &&
      id === recovery.tabId &&
      (tab.url !== recovery.url || (tab.pendingUrl && tab.pendingUrl !== recovery.url))
    ) {
      abortControlRecovery();
      return;
    }
    if (!control || !control.tabIds.includes(id)) return;
    if (!inScope(tab, control)) {
      if (id === control.tabId) void release(true, false, 'tab_scope_changed');
      else {
        control.tabIds = control.tabIds.filter((t) => t !== id);
        publish();
      }
      return;
    }
    if (grant?.id !== id) {
      if (id === control.tabId && (info.url || info.status === 'complete')) refreshTaskTarget();
      return;
    }
    if (info.url) {
      grantedDocument = undefined;
      navigationRevision++;
      refreshCdpDiagnostics();
      invalidate('navigation');
      if (!allowed(info.url)) {
        refreshTaskTarget();
        return;
      }
      grant.url = info.url;
    }
    if (info.title) grant.title = info.title.slice(0, 500);
    changed(currentGrant());
  });
  function adoptPopup(id: number, opener: number, verifiedSource = false) {
    const session = control;
    if (!session || recovery || !session.tabIds.includes(opener)) return;
    const work = async () => {
      if (
        control !== session ||
        recovery ||
        session.tabIds.includes(id) ||
        session.tabIds.length >= 8
      )
        return;
      const parent = await step(chrome.tabs.get(opener), 'tabs.get').catch(() => null);
      let fresh = await step(chrome.tabs.get(id), 'tabs.get').catch(() => null);
      if (
        control !== session ||
        recovery ||
        !parent ||
        !inScope(parent, session) ||
        !fresh ||
        (!verifiedSource && fresh.openerTabId !== opener) ||
        fresh.incognito
      )
        return;
      if (
        fresh.url &&
        fresh.url !== 'about:blank' &&
        (!allowed(fresh.url) || isBlockedUrl(fresh.url))
      )
        return;
      if (fresh.windowId !== session.windowId) {
        await step(chrome.tabs.move(id, { windowId: session.windowId, index: -1 }), 'tabs.move');
        fresh = await step(chrome.tabs.get(id), 'tabs.get');
      }
      if (control !== session || recovery) return;
      await step(
        recordTask(session.sessionId, session.windowId, session.groupId, id, true),
        'recordTask',
      );
      if (control !== session || recovery) {
        if (recovery) return;
        await step(cleanupTask(session.sessionId), 'cleanupTask').catch(() => {});
        return;
      }
      await step(groupOwnedTab(session, id), 'groupOwnedTab');
      if (control !== session || recovery) {
        if (recovery) return;
        await step(cleanupTask(session.sessionId), 'cleanupTask').catch(() => {});
        return;
      }
      session.tabIds.push(id);
      popupSources.set(id, { sessionId: session.sessionId, opener });
      newPopups.push(id);
      publish();
    };
    popupQueue = popupQueue
      .catch(() => {})
      .then(work)
      .catch((error) => {
        // A wedged Chrome call abandons only this popup; the queue moves on.
        if (error instanceof DeadlineExceeded)
          recordDiagnostic('operation-error', 'other', {
            source: 'executor',
            level: 'warn',
            code: 'POPUP_ADOPT_TIMEOUT',
          });
      });
  }
  if (chrome.webNavigation?.onCreatedNavigationTarget) {
    // Navigation source is authoritative even for noopener/background tabs;
    // tabs.openerTabId may instead refer to the current foreground tab.
    chrome.webNavigation.onCreatedNavigationTarget.addListener((event) => {
      if (control?.tabIds.includes(event.sourceTabId))
        adoptPopup(event.tabId, event.sourceTabId, true);
    });
  } else {
    chrome.tabs.onCreated.addListener((tab) => {
      if (tab.id !== undefined && tab.openerTabId !== undefined && !tab.incognito)
        adoptPopup(tab.id, tab.openerTabId);
    });
  }
  // Browser focus is the user's, not an authorization or routing signal.
  const lostTab = (id: number, cause: 'tab_lost' | 'tab_scope_changed' = 'tab_lost') => {
    if (!control?.tabIds.includes(id)) return;
    if (id === control.tabId) void release(true, false, cause);
    else {
      control.tabIds = control.tabIds.filter((t) => t !== id);
      publish();
    }
  };
  // Dragging the task tab out of its window moves it; it is not closed.
  chrome.tabs.onDetached.addListener((id) => lostTab(id, 'tab_scope_changed'));
  chrome.tabs.onRemoved.addListener((id) => lostTab(id));
  chrome.tabGroups.onRemoved?.addListener((group) => {
    const session = control;
    if (session) forgetGroup(session, group.id);
  });
  chrome.windows.onRemoved.addListener((id) => {
    if (control?.windowId === id && control.tabIds.length)
      void release(true, false, 'window_closed');
  });
}

// Only called by the user's panel button, never exposed as an Agent tool.
export async function revealTask() {
  const session = control;
  if (!session) fail('CONTROL_NOT_GRANTED');
  const tab = await chrome.tabs.get(session.tabId);
  if (control !== session || !inScope(tab, session)) fail('TASK_TAB_UNAVAILABLE');
  if (session.groupId !== null && session.tabId !== session.borrowedTabId)
    await chrome.tabGroups.update(session.groupId, { collapsed: false });
  if (control !== session) stopped('control_changed');
  await chrome.tabs.update(session.tabId, { active: true });
  if (control === session) await chrome.windows.update(session.windowId, { focused: true });
}

async function dispatchPointer(
  params: Record<string, unknown>,
  check: () => void,
  send: (method: keyof CdpResults, params: Record<string, unknown>) => Promise<unknown>,
  show: (action: string, point: Point, moving?: boolean) => Promise<unknown>,
) {
  return pointerMotion.dispatch(params, {
    check,
    send: (point) => send('Input.dispatchMouseEvent', point),
    show,
    viewport: async () => {
      const result = (await send('Runtime.evaluate', {
        expression:
          '({width:innerWidth,height:innerHeight,reducedMotion:matchMedia("(prefers-reduced-motion: reduce)").matches})',
        returnByValue: true,
      })) as { result?: { value?: { width: number; height: number; reducedMotion?: boolean } } };
      if (!result.result?.value) fail('OBSERVATION_UNAVAILABLE');
      return result.result.value;
    },
    hit: async (point) =>
      hitTestPoint(send, point, {
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false,
      }),
  });
}

/** Same-tab descendants of one document, located through recorded parent document IDs. */
async function recoveryChildDocuments(tabId: number, rootDocumentId: string) {
  type Frame = chrome.webNavigation.GetAllFrameResultDetails & {
    documentId?: string;
    parentDocumentId?: string;
  };
  const frames = ((await chrome.webNavigation.getAllFrames({ tabId })) ?? []) as Frame[];
  const documents: RecoveryDocument[] = [];
  const parents = new Set([rootDocumentId]);
  let truncated = false;
  for (let added = true; added;) {
    added = false;
    for (const frame of frames) {
      if (
        !frame.documentId ||
        !frame.parentDocumentId ||
        !parents.has(frame.parentDocumentId) ||
        parents.has(frame.documentId)
      )
        continue;
      parents.add(frame.documentId);
      added = true;
      // Other extensions' pages cannot be scripted; their own iframe elements are found in the parent.
      if (!/^https?:/.test(frame.url)) continue;
      if (documents.length >= RECOVERY_CHILD_DOCUMENTS) {
        truncated = true;
        continue;
      }
      documents.push({ documentId: frame.documentId, frameId: frame.frameId, url: frame.url });
    }
  }
  return { documents, truncated };
}

export async function inspectRecoveryFrames(recoveryId: string, commandDeadline = Infinity) {
  const lease = recovery;
  if (
    !lease ||
    lease.recoveryId !== recoveryId ||
    lease.attempted ||
    !lease.frameSelection ||
    !lease.document ||
    !recoveryHooks?.frameSelectionEnabled?.()
  )
    fail('RECOVERY_UNAVAILABLE');
  const deadline = Math.min(
    lease.expiresAt,
    commandDeadline,
    Date.now() + CONTROL_RECOVERY_ATTEMPT_MS,
  );
  const check = () => {
    if (
      recovery !== lease ||
      control !== lease.session ||
      consentRevision !== lease.consent ||
      !recoveryHooks?.enabled() ||
      !recoveryHooks.frameSelectionEnabled?.() ||
      Date.now() >= deadline
    )
      fail('RECOVERY_UNAVAILABLE');
  };
  check();
  lease.inspectionWork ??= boundedCdp(async () => {
    await assertPageDocument(lease.document!);
    check();
    const allowClosedShadow = recoveryHooks?.closedShadowEnabled?.() === true;
    const childFrames = allowClosedShadow && recoveryHooks?.childFramesEnabled?.() === true;
    const root: RecoveryDocument = {
      documentId: lease.document!.documentId,
      frameId: 0,
      url: lease.url,
    };
    let truncated = false;
    let documents = [root];
    if (childFrames) {
      const children = await recoveryChildDocuments(lease.tabId, root.documentId);
      check();
      truncated = children.truncated;
      documents = [root, ...children.documents];
    }
    const inspect = (target: RecoveryDocument) =>
      chrome.scripting.executeScript({
        target: { tabId: lease.tabId, documentIds: [target.documentId] },
        world: 'ISOLATED',
        func: recoveryFrameScript,
        args: [
          {
            action: 'inspect',
            recoveryId,
            expiresAt: lease.expiresAt,
            ownId: chrome.runtime.id,
            url: target.url,
            allowClosedShadow,
          },
        ],
      });
    const settled = await Promise.allSettled(documents.map(inspect));
    check();
    await assertPageDocument(lease.document!);
    check();
    const candidates: RecoveryFrameInspection['candidates'] = [];
    const owners = new Map<string, RecoveryDocument>();
    settled.forEach((outcome, index) => {
      const target = documents[index]!;
      const result = outcome.status === 'fulfilled' ? outcome.value[0] : undefined;
      const inspection =
        result?.documentId === target.documentId &&
        result.frameId === target.frameId &&
        !result.result?.error
          ? result.result?.inspection
          : undefined;
      // The root document is required; an unreadable child only narrows coverage.
      if (!inspection) {
        if (index === 0) fail('RECOVERY_UNAVAILABLE');
        truncated = true;
        return;
      }
      if (inspection.truncated) truncated = true;
      for (const candidate of inspection.candidates) {
        if (candidates.length >= 16) {
          truncated = true;
          break;
        }
        candidates.push(candidate);
        owners.set(candidate.id, target);
      }
    });
    lease.candidateDocuments = owners;
    lease.inspection = {
      candidates,
      truncated,
      coverage: childFrames
        ? 'documents-open-and-closed-shadow'
        : allowClosedShadow
          ? 'root-document-open-and-closed-shadow'
          : 'root-document-open-shadow',
    };
    return lease.inspection;
  }, check);
  try {
    await lease.inspectionWork;
    await assertPageDocument(lease.document);
    check();
    return currentControlRecovery();
  } catch (error) {
    if (recovery === lease) abortControlRecovery(Date.now() >= deadline ? 'expired' : 'failed');
    throw error;
  }
}

export async function recoverControl(
  recoveryId: string,
  commandDeadline = Infinity,
  selectedCandidateIds?: string[],
  automatic = false,
) {
  const lease = recovery;
  if (!lease || lease.recoveryId !== recoveryId || lease.attempted) fail('RECOVERY_UNAVAILABLE');
  if (!automatic) {
    const attempts = recoveryAttempts.get(lease.session) ?? [];
    if (!recoveryBudgetAvailable(attempts)) {
      abortControlRecovery('failed');
      fail('RECOVERY_UNAVAILABLE');
    }
    recoveryAttempts.set(lease.session, [...attempts, Date.now()]);
  }
  lease.attempted = true;
  const deadline = Math.min(
    lease.expiresAt,
    commandDeadline,
    Date.now() + CONTROL_RECOVERY_ATTEMPT_MS,
  );
  const check = () => {
    if (
      !recoveryHooks?.enabled() ||
      recovery !== lease ||
      control !== lease.session ||
      consentRevision !== lease.consent ||
      control.tabId !== lease.tabId ||
      (automatic && selectedCandidateIds && !recoveryHooks?.automaticRemovalEnabled?.()) ||
      Date.now() >= deadline
    )
      fail('RECOVERY_UNAVAILABLE');
  };
  const checkTab = async () => {
    check();
    const tab = await chrome.tabs.get(lease.tabId);
    check();
    if (
      !inScope(tab, lease.session) ||
      !inspectable(tab) ||
      tab.url !== lease.url ||
      (tab.pendingUrl && tab.pendingUrl !== lease.url) ||
      isBlockedUrl(tab.url)
    )
      fail('RECOVERY_UNAVAILABLE');
    return tab;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = serial(async () => {
    let attached = false;
    let committed = false;
    try {
      await checkTab();
      if (selectedCandidateIds) {
        if (
          !lease.frameSelection ||
          !lease.document ||
          !lease.inspection ||
          !recoveryHooks?.frameSelectionEnabled?.() ||
          !selectedCandidateIds.length ||
          selectedCandidateIds.length > 16 ||
          new Set(selectedCandidateIds).size !== selectedCandidateIds.length ||
          selectedCandidateIds.some(
            (id) => !lease.inspection!.candidates.some((candidate) => candidate.id === id),
          )
        )
          fail('RECOVERY_UNAVAILABLE');
        await assertPageDocument(lease.document);
        check();
        // Each candidate is removed only by the document that reported it.
        const groups = new Map<string, { target: RecoveryDocument; ids: string[] }>();
        for (const id of selectedCandidateIds) {
          const target = lease.candidateDocuments?.get(id) ?? {
            documentId: lease.document.documentId,
            frameId: 0,
            url: lease.url,
          };
          const group = groups.get(target.documentId) ?? { target, ids: [] };
          group.ids.push(id);
          groups.set(target.documentId, group);
        }
        const removal = {
          automatic,
          nonce: crypto.randomUUID(),
          deadline,
          expected: new Map([...groups].map(([id, group]) => [id, group.target])),
          authorized: new Set<string>(),
        };
        lease.removal = removal;
        // Persist uncertainty before dispatch: a late script may remove nodes even if attach fails.
        lease.removalReceipt = { requested: selectedCandidateIds.length, outcome: 'unknown' };
        recoveryHooks?.onSuspended(currentControlRecovery()!);
        const results = await Promise.all(
          [...groups.values()].map(({ target, ids }) =>
            chrome.scripting
              .executeScript({
                target: { tabId: lease.tabId, documentIds: [target.documentId] },
                world: 'ISOLATED',
                func: recoveryFrameScript,
                args: [
                  {
                    action: 'remove',
                    recoveryId,
                    expiresAt: deadline,
                    ownId: chrome.runtime.id,
                    url: target.url,
                    selected: ids,
                    nonce: removal.nonce,
                  },
                ],
              })
              .then(([result]) => ({ result, target, ids })),
          ),
        );
        check();
        if (
          results.some(
            ({ result, target, ids }) =>
              result?.documentId !== target.documentId ||
              result.frameId !== target.frameId ||
              result.result?.error ||
              result.result?.removed !== ids.length ||
              !removal.authorized.has(target.documentId),
          )
        )
          fail('RECOVERY_UNAVAILABLE');
        await assertPageDocument(lease.document);
        check();
      }
      if (blockedAttachments.has(lease.tabId)) fail('DEBUGGER_DETACH_FAILED');
      await attachTab({ tabId: lease.tabId });
      attached = true;
      await checkTab();
      const initialization = {
        tabId: lease.tabId,
        valid: () => {
          try {
            check();
            return true;
          } catch {
            return false;
          }
        },
      };
      initializingFrames = initialization;
      await diagnosticSend({ tabId: lease.tabId }, 'Page.enable');
      check();
      await enableFrames({ tabId: lease.tabId }, initialization.valid);
      check();
      await diagnosticSend({ tabId: lease.tabId }, 'Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
      check();
      const document = (await diagnosticSend({ tabId: lease.tabId }, 'Page.getFrameTree')).frameTree
        ?.frame;
      check();
      if (typeof document?.id !== 'string' || typeof document?.loaderId !== 'string')
        fail('OBSERVATION_UNAVAILABLE');
      invalidate('target_attach');
      const recoveryGeneration = generation;
      const actions = new PageActions({
        send: async (method, params, sessionId) => {
          await checkTab();
          if (sessionId && frameSessions().get(sessionId)?.tabId !== lease.tabId)
            fail('FRAME_UNAVAILABLE');
          const result = await diagnosticSend(
            { tabId: lease.tabId, ...(sessionId ? { sessionId } : {}) },
            method,
            params,
          );
          check();
          if (generation !== recoveryGeneration) fail('PAGE_CHANGED');
          return result;
        },
        check,
        refs,
        generation: recoveryGeneration,
        mouse: async () => fail('RECOVERY_UNAVAILABLE'),
        preview: async () => fail('RECOVERY_UNAVAILABLE'),
        dragData: () => null,
      });
      const observation = await actions.snapshot(false, [], true);
      if (!observation.nodeCount) fail('OBSERVATION_UNAVAILABLE');
      const freshDocument = (await diagnosticSend({ tabId: lease.tabId }, 'Page.getFrameTree'))
        .frameTree?.frame;
      check();
      if (freshDocument?.id !== document.id || freshDocument?.loaderId !== document.loaderId)
        fail('PAGE_CHANGED');
      const tab = await checkTab();
      grant = {
        id: lease.tabId,
        windowId: tab.windowId,
        url: lease.url,
        title: (tab.title || '').slice(0, 500),
      };
      grantedDocument = lease.document;
      recoveredRefs = automatic ? lease.refs : undefined;
      clearTimeout(lease.timer);
      recovery = undefined;
      initializingFrames = undefined;
      parked = false;
      committed = true;
      publish();
      return {
        recovered: true,
        recoveryId,
        observation,
        target: currentGrant(),
        replayed: false,
        ...(lease.foreignFrame ? { pageMayHaveChanged: true as const } : {}),
        ...(selectedCandidateIds
          ? {
              removal: {
                requested: selectedCandidateIds.length,
                removed: selectedCandidateIds.length,
                outcome: 'completed' as const,
              },
            }
          : {}),
      };
    } finally {
      if (initializingFrames?.tabId === lease.tabId) initializingFrames = undefined;
      // The serialized attach queue stays owned until late completion is cleaned up.
      // A newer task cannot attach on this tab before this lease is detached.
      if (attached && !committed)
        await detachTab({ tabId: lease.tabId }).catch(() => {
          blockedAttachments.add(lease.tabId);
        });
    }
    // Recovery bounds itself by its lease deadline and must keep the queue until
    // late completion is cleaned up.
  }, Infinity);
  try {
    return await Promise.race([
      attempt,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error('Recovery attempt expired'), { code: 'RECOVERY_EXPIRED' }),
            ),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } catch (error) {
    // A failed automatic attempt leaves the unexpired lease for the Agent's own decision.
    if (automatic && recovery === lease && Date.now() < lease.expiresAt) lease.attempted = false;
    else if (rearmAfterForeignRefusal(lease, error, selectedCandidateIds)) throw error;
    else if (recovery === lease)
      abortControlRecovery(Date.now() >= deadline ? 'expired' : 'failed');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A reattachment without removal that Chrome refused because a foreign extension
 * frame is still embedded removed nothing and ran no input. Re-arm the lease under a
 * new recovery ID so the Agent can inspect and explicitly select that frame, instead
 * of ending the task. Removal still needs the existing consent path.
 */
function rearmAfterForeignRefusal(
  lease: RecoveryLease,
  error: unknown,
  selectedCandidateIds: string[] | undefined,
) {
  if (
    selectedCandidateIds?.length ||
    (error as { code?: string })?.code !== 'FOREIGN_FRAME_PRESENT' ||
    recovery !== lease ||
    !lease.frameSelection ||
    lease.removal ||
    Date.now() >= lease.expiresAt
  )
    return false;
  lease.recoveryId = crypto.randomUUID();
  lease.foreignFrame = true;
  lease.attempted = false;
  lease.inspection = undefined;
  lease.inspectionWork = undefined;
  lease.candidateDocuments = undefined;
  recordDiagnostic('operation-result', undefined, {
    source: 'executor',
    method: 'recover-control',
    status: 'error',
    code: 'FOREIGN_FRAME_PRESENT',
  });
  recoveryHooks?.onSuspended(currentControlRecovery()!);
  return true;
}

/** Foreign extension frames still present, and whether any document could not be checked. */
async function foreignFramesPresent(
  lease: RecoveryLease,
  closedShadow: boolean,
  childFrames: boolean,
) {
  if (!lease.document) return { present: 0, failed: false };
  const root: RecoveryDocument = {
    documentId: lease.document.documentId,
    frameId: 0,
    url: lease.url,
  };
  const children =
    closedShadow && childFrames
      ? await recoveryChildDocuments(lease.tabId, root.documentId)
      : { documents: [], truncated: false };
  const documents = [root, ...children.documents];
  const settled = await Promise.allSettled(
    documents.map((target) =>
      chrome.scripting.executeScript({
        target: { tabId: lease.tabId, documentIds: [target.documentId] },
        world: 'ISOLATED',
        func: recoveryFrameScript,
        args: [
          {
            action: 'probe',
            recoveryId: lease.recoveryId,
            expiresAt: lease.expiresAt,
            ownId: chrome.runtime.id,
            url: target.url,
            allowClosedShadow: closedShadow,
          },
        ],
      }),
    ),
  );
  let present = 0;
  let failed = children.truncated;
  settled.forEach((outcome) => {
    const inspection =
      outcome.status === 'fulfilled' ? outcome.value[0]?.result?.inspection : undefined;
    if (inspection) {
      present += inspection.candidates.length;
      if (inspection.truncated) failed = true;
    } else failed = true;
  });
  return { present, failed };
}

/**
 * One extension-side reattachment, with inspected removal only under a current UI grant.
 * Returns the fresh recovery evidence, or undefined after leaving the lease untouched.
 */
export async function autoRecoverControl() {
  const lease = recovery;
  if (!lease || lease.attempted || lease.automaticTried || !recoveryHooks?.automaticEnabled?.())
    return undefined;
  lease.automaticTried = true;
  const now = Date.now();
  const attempts = autoRecoveryAttempts.get(lease.session) ?? [];
  if (
    attempts.length >= AUTO_RECOVERY_TASK_LIMIT ||
    attempts.filter((at) => now - at < AUTO_RECOVERY_BURST_MS).length >= AUTO_RECOVERY_BURST_LIMIT
  )
    return undefined;
  autoRecoveryAttempts.set(lease.session, [...attempts, now]);
  const record = (status: 'success' | 'error', code?: DiagnosticCode, count?: number) =>
    recordDiagnostic('operation-result', undefined, {
      source: 'executor',
      method: 'recover-control',
      status,
      ...(code ? { code } : {}),
      ...(count ? { count } : {}),
    });
  recordDiagnostic('operation-start', undefined, { source: 'executor', method: 'recover-control' });
  const closedShadow = recoveryHooks?.closedShadowEnabled?.() === true;
  const childFrames = recoveryHooks?.childFramesEnabled?.() === true;
  // Reconnect must restore the original scan scope before another probe or attach.
  const ready = () =>
    recoveryHooks?.enabled() &&
    recoveryHooks?.automaticEnabled?.() &&
    (!closedShadow || recoveryHooks?.closedShadowEnabled?.()) &&
    (!childFrames || recoveryHooks?.childFramesEnabled?.());
  const until = Math.min(lease.expiresAt, now + AUTO_RECOVERY_WAIT_MS);
  let selectedCandidateIds: string[] | undefined;
  await new Promise((resolve) => setTimeout(resolve, AUTO_RECOVERY_SETTLE_MS));
  // At most one probe per 100ms within the original recovery window.
  for (;;) {
    if (recovery !== lease || lease.attempted || Date.now() >= until) {
      record('error', 'RECOVERY_DECLINED');
      return undefined;
    }
    if (!ready()) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    recordDiagnostic('operation-start', undefined, {
      source: 'executor',
      method: 'inspect-recovery-frames',
    });
    const probe = await foreignFramesPresent(lease, closedShadow, childFrames).catch(() => ({
      present: 0,
      failed: true,
    }));
    const code = probe.failed
      ? 'RECOVERY_PROBE_FAILED'
      : probe.present
        ? 'FOREIGN_FRAME_PRESENT'
        : undefined;
    recordDiagnostic('operation-result', undefined, {
      source: 'executor',
      method: 'inspect-recovery-frames',
      status: code ? 'error' : 'success',
      ...(code ? { code } : {}),
      ...(probe.present ? { count: probe.present } : {}),
    });
    if (!ready()) continue;
    if (!code) break;
    if (!probe.failed && probe.present && recoveryHooks?.automaticRemovalEnabled?.()) {
      try {
        const inspected = await inspectRecoveryFrames(lease.recoveryId, until);
        if (
          !ready() ||
          !recoveryHooks?.automaticRemovalEnabled?.() ||
          !inspected?.inspection ||
          inspected.inspection.truncated ||
          !inspected.inspection.candidates.length
        ) {
          record('error', 'RECOVERY_DECLINED');
          return undefined;
        }
        selectedCandidateIds = inspected.inspection.candidates.map((candidate) => candidate.id);
        break;
      } catch {
        record('error', 'RECOVERY_PROBE_FAILED');
        return undefined;
      }
    }
    if (Date.now() + 100 >= until) {
      record('error', 'RECOVERY_DECLINED');
      return undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (recovery !== lease || lease.attempted || !ready() || Date.now() >= until) return undefined;
  try {
    const result = await recoverControl(lease.recoveryId, Infinity, selectedCandidateIds, true);
    record('success');
    return result;
  } catch (error) {
    recordDiagnostic('operation-result', undefined, {
      source: 'executor',
      method: 'recover-control',
      status: 'error',
      code: 'RECOVERY_ATTACH_FAILED',
      errorKind: safeError(error).errorKind,
    });
    return undefined;
  }
}

/** Rebind pre-detach refs after an automatic recovery; old nodes are revalidated on use. */
export function restoreRecoveredRefs(list: string[]) {
  const saved = recoveredRefs;
  if (!saved) return 0;
  let restored = 0;
  for (const ref of list) {
    const entry = saved.get(ref);
    if (!entry || refs.has(ref)) continue;
    refs.set(ref, { ...entry, generation, rebound: true });
    restored++;
  }
  return restored;
}

type InputExecution = {
  stage: 'prepare' | 'commit';
  consumed: boolean;
  inputState?: unknown;
  inputFocused?: boolean;
  validate: () => void;
};
export type ExecutionOptions = {
  beforeInput?: () => void;
  beforeTabAction?: () => void;
};

export async function execute(
  command: Command,
  deadline: number,
  options?: ExecutionOptions,
): Promise<any> {
  // The first browser operation ends the task start's automatic reattachment (#53):
  // from here a detach can interrupt an action, so recovery needs the task's rules.
  if (taskStart?.session === control) endTaskStartWindow();
  const action = command.op === 'dialog' && command.action === 'get' ? 'dialog-get' : command.op;
  const target = command.op === 'open' || command.op === 'new-tab' ? command.url : grant?.url;
  if (
    target &&
    !['finish', 'pause', 'stop', 'tabs', 'switch-tab', 'close-tab', 'finalize'].includes(command.op)
  )
    assertSiteAction(target, action);
  if (
    !['fill', 'type'].includes(command.op) ||
    !('ref' in command) ||
    !command.ref ||
    !recoveryHooks?.automaticRemovalEnabled?.() ||
    !control ||
    !grant ||
    !grantedDocument ||
    recovery
  )
    return executeInternal(command, deadline, options);
  const session = control;
  const consent = consentRevision;
  const document = grantedDocument;
  const ref = command.ref;
  const savedRef = refs.get(ref);
  if (!savedRef) return executeInternal(command, deadline, options);
  const beforeLoss = lossRevision;
  const validate = () => {
    if (
      control !== session ||
      session.tabId !== document.tabId ||
      consentRevision !== consent ||
      !recoveryHooks?.automaticRemovalEnabled?.()
    )
      fail('STOPPED');
    if (Date.now() >= deadline) fail('COMMAND_EXPIRED');
    options?.beforeInput?.();
  };
  const checkpoint: InputExecution = { stage: 'prepare', consumed: false, validate };
  validate();
  let preparationError: unknown;
  try {
    await executeInternal(command, deadline, options, checkpoint);
  } catch (error) {
    validate();
    // Chrome may reject the CDP call before delivering its onDetach event.
    preparationError = error;
  }
  // Focus can detach asynchronously after its CDP acknowledgement. No text was sent yet.
  await new Promise((resolve) => setTimeout(resolve, 100));
  validate();
  const suspended = recovery as RecoveryLease | undefined;
  if (preparationError && !suspended) throw preparationError;
  if (suspended) {
    if (suspended.session !== session || suspended.document?.documentId !== document.documentId)
      fail('CONTROL_SUSPENDED');
    const recovered = await autoRecoverControl();
    validate();
    if (!recovered?.recovered) fail('CONTROL_SUSPENDED');
    if (recovered.pageMayHaveChanged)
      // Another extension's frame interrupted (#30): do not type into a page
      // that may have lost its dialog; hand back fresh evidence instead.
      return markRecoveredWithoutInput(
        { inputSent: false, pageMayHaveChanged: true },
        {
          scope: session,
          beforeLoss,
          afterLoss: lossRevision,
          recovered: recovered as {
            observation: unknown;
            target: unknown;
            pageMayHaveChanged?: true;
          },
        },
      );
    restoreRecoveredRefs([ref]);
  }
  await assertPageDocument(document);
  validate();
  if (checkpoint.inputState === undefined) fail('INPUT_NOT_PREPARED');
  if (command.op === 'type' && !checkpoint.inputFocused) fail('INPUT_NOT_PREPARED');
  const freshRef = refs.get(ref);
  if (
    !freshRef ||
    freshRef.backendNodeId !== savedRef.backendNodeId ||
    freshRef.frame.id !== savedRef.frame.id
  )
    fail('PAGE_CHANGED');
  checkpoint.stage = 'commit';
  const result = await executeInternal(command, deadline, options, checkpoint);
  return lossRevision > beforeLoss
    ? markInputRecovery(result, { scope: session, beforeLoss, afterLoss: lossRevision })
    : result;
}

async function executeInternal(
  command: Command,
  deadline: number,
  options?: ExecutionOptions,
  checkpoint?: InputExecution,
): Promise<any> {
  if (command.op === 'inspect-recovery-frames')
    return inspectRecoveryFrames(command.recoveryId, deadline);
  if (command.op === 'recover-control')
    return recoverControl(command.recoveryId, deadline, command.selectedCandidateIds);
  if (recovery && !['stop', 'finalize'].includes(command.op)) fail('CONTROL_SUSPENDED');
  const startedOperationRevision = operationRevision;
  if (command.op === 'finalize') {
    if (Date.now() > deadline) fail('COMMAND_EXPIRED');
    if (control && control.sessionId !== command.taskId)
      fail('STALE_TASK', '该任务已经结束，不能清理另一个任务');
    if (control && command.keep.some((id) => !control!.tabIds.includes(id)))
      fail('TAB_NOT_GRANTED');
    await release(false, true, 'finalize');
    const result = await cleanupTask(command.taskId, command.keep);
    publish();
    return result;
  }
  if (command.op === 'finish' || command.op === 'pause') {
    operationRevision++;

    const session = control;
    if (Date.now() > deadline) fail('COMMAND_EXPIRED');
    parked = true;
    invalidate();
    await serial(() => detachCurrent(true));
    if (control !== session) stopped('control_changed');
    if (session)
      await markTask(session, command.op === 'finish' ? 'finished' : 'paused').catch(() => {});
    if (Date.now() > deadline) fail('COMMAND_EXPIRED');
    await chrome.action.setBadgeText({ text: '' });
    clearTimeout(pauseTimer);
    if (session)
      pauseTimer = setTimeout(
        () => {
          if (control === session && parked) void release(true, false, 'pause_timeout');
        },
        10 * 60 * 1000,
      );
    return { finished: true, debuggerDetached: true };
  }
  if (command.op === 'stop') {
    await release(true, false, 'command_stop');
    return { stopped: true };
  }
  const session = control;
  const checkOperation = () => {
    if (operationRevision !== startedOperationRevision) stopped('operation_changed');
    if (control !== session) stopped('control_changed');
    if (Date.now() > deadline) fail('COMMAND_EXPIRED');
  };
  const checkTabAction = () => {
    checkOperation();
    options?.beforeTabAction?.();
  };
  if (command.op === 'tabs') {
    const taskOnly = command.scope === 'task';
    if (taskOnly && !session) return { tabs: [], control: null };
    if (taskOnly) await drainWithin(popupQueue, POPUP_STEP_LIMIT_MS);
    const tabs = await chrome.tabs.query(
      taskOnly ? { windowId: session!.windowId } : { windowType: 'normal' },
    );
    checkOperation();
    const eligible = tabs.filter(manageable).filter((tab) => !taskOnly || inScope(tab, session));
    const offset = command.offset ?? 0;
    const end = offset + (command.limit ?? 50);
    return {
      control: currentControl(),
      ...(!taskOnly && end < eligible.length ? { nextOffset: end } : {}),
      tabs: eligible.slice(offset, end).map((tab) => ({
        id: tab.id,
        windowId: tab.windowId,
        ...(canReadPage(tab)
          ? { url: tab.url.slice(0, 2048), title: (tab.title || '').slice(0, 500) }
          : { restricted: true }),
        active: tab.active,
        selected: tab.id === session?.tabId,
        closable: !tab.pendingUrl && siteAccessMode(tab.url) === 'interactive',
      })),
    };
  }
  if (command.op === 'switch-tab') {
    const tab = await findBrowserTab(command.tabId);
    checkTabAction();
    if (!inScope(tab, session)) {
      const document = await getPageDocument(tab);
      checkTabAction();
      // An explicit switch may change window and scope. Preserve the old pages
      // as on use-current-tab, and attach only to the revalidated document.
      const assertActive = () => {
        if (Date.now() > deadline) fail('COMMAND_EXPIRED');
        options?.beforeTabAction?.();
      };
      return useExistingTab(document, assertActive);
    }
  }
  if (command.op === 'close-tab') {
    const { tabId } = command;
    checkTabAction();
    const selected = session?.tabId === tabId;
    let replacement: number | undefined;
    const staleTabs = new Set<number>();
    if (selected) {
      const knownTabs = [...session.tabIds];
      const tabs = await chrome.tabs.query({ windowId: session.windowId });
      checkTabAction();
      const candidates = tabs.filter((tab) => tab.id !== tabId && inScope(tab, session));
      for (const id of knownTabs)
        if (id !== tabId && !candidates.some((tab) => tab.id === id)) staleTabs.add(id);
      replacement = (candidates.find(inspectable) ?? candidates[0])?.id;
      await serial(async () => {
        checkTabAction();
        await detachCurrent(true);
      });
    }
    let removing = false;
    try {
      await closeBrowserTab(session?.sessionId, tabId, async () => {
        const latest = await findBrowserTab(tabId);
        checkTabAction();
        if (latest.pendingUrl) fail('PAGE_LOADING');
        assertSiteAction(latest.url, 'close-tab');
        if (session) {
          if (selected && replacement !== undefined && !session.tabIds.includes(replacement))
            fail('PAGE_CHANGED');
          if (session.tabIds.includes(tabId)) {
            const remaining = session.tabIds.filter((id) => id !== tabId && !staleTabs.has(id));
            if (selected && replacement === undefined && remaining.length) fail('PAGE_CHANGED');
            session.tabIds = remaining;
            if (replacement !== undefined) session.tabId = replacement;
            removing = true;
          }
        }
        await chrome.tabs.remove(tabId);
      });
    } catch (error) {
      if (session && control === session && removing) {
        session.tabIds.push(tabId);
        if (selected) session.tabId = tabId;
      }
      if (control === session && selected) await syncTarget().catch(() => {});
      throw error;
    }
    if (!session || control !== session) return { closed: true, tabId };
    if (selected && replacement === undefined) {
      await release(true, false, 'finalize');
      return { closed: true, tabId, controlEnded: true };
    }
    if (selected) await syncTarget();
    publish();
    return { closed: true, tabId, selectedTabId: session.tabId };
  }
  if (!session) {
    if (command.op === 'dialog' && command.action === 'get') return { dialog: null };
    fail('CONTROL_NOT_GRANTED', '请先用 open 创建 Agent 工作标签');
  }
  const checkSession = () => {
    checkOperation();
    if (grant && !['open', 'new-tab', 'switch-tab'].includes(command.op))
      assertSiteAction(
        grant.url,
        command.op === 'dialog' && command.action === 'get' ? 'dialog-get' : command.op,
      );
  };
  if (command.op === 'dialog') {
    checkSession();
    const current = dialog;
    if (command.action === 'get') return { dialog: current ? { ...current } : null };
    if (!current || !session.tabIds.includes(current.tabId)) fail('NO_DIALOG');
    await diagnosticSend(
      { tabId: current.tabId, ...(current.sessionId ? { sessionId: current.sessionId } : {}) },
      'Page.handleJavaScriptDialog',
      {
        accept: command.action === 'accept',
        ...(command.promptText !== undefined ? { promptText: command.promptText } : {}),
      },
    );
    checkSession();
    if (dialog === current) dialog = null;
    return { handled: true, type: current.type };
  }
  if (command.op === 'wait') {
    await markTask(session, 'ready');
    checkSession();
    const until = Math.min(deadline, Date.now() + command.timeoutMs);
    while (Date.now() < until) {
      checkSession();
      if (dialog) fail('DIALOG_OPEN', `${dialog.type}: ${dialog.message}; use dialog`);
      if (command.condition === 'new-tab') {
        await drainWithin(popupQueue, POPUP_STEP_LIMIT_MS);
        const id = newPopups.find((id) => session.tabIds.includes(id));
        if (id !== undefined) {
          newPopups.splice(newPopups.indexOf(id), 1);
          return { matched: true, tabId: id };
        }
      } else if (command.condition === 'url' || command.condition === 'loaded') {
        const tab = await chrome.tabs.get(session.tabId);
        checkSession();
        if (
          inScope(tab, session) &&
          inspectable(tab) &&
          !isBlockedUrl(tab.url) &&
          tab.status === 'complete' &&
          !tab.pendingUrl &&
          (command.condition !== 'url' || tab.url === command.url)
        )
          return { matched: true, url: tab.url };
      } else {
        try {
          let matches: { ref: string; state: any }[];
          if (command.selector)
            matches = (
              (await execute(
                { op: 'find', selector: command.selector, frameId: command.frameId },
                until,
              )) as { matches: typeof matches }
            ).matches;
          else if (command.ref)
            matches = [
              {
                ref: command.ref,
                state: await execute({ op: 'inspect', ref: command.ref }, until),
              },
            ];
          else {
            const tab = await chrome.tabs.get(session.tabId);
            checkSession();
            if (!inScope(tab, session) || !inspectable(tab)) fail('PAGE_LOADING');
            if (isBlockedUrl(tab.url)) fail('BLOCKED_URL');
            parked = false;
            await syncTarget();
            checkSession();
            const version = generation;
            const verify = () => {
              checkSession();
              if (generation !== version) fail('PAGE_CHANGED');
            };
            const actions = new PageActions({
              send: (method, params = {}, sessionId) => {
                verify();
                return boundedCdp(
                  () =>
                    diagnosticSend(
                      { tabId: session.tabId, ...(sessionId ? { sessionId } : {}) },
                      method,
                      params,
                    ),
                  verify,
                );
              },
              check: verify,
              refs,
              generation,
              mouse: async () => {},
              preview: async () => {},
              dragData: () => null,
            });
            for (const frame of await actions.safeFrames()) {
              if (command.frameId && frame.id !== command.frameId) continue;
              if (await actions.query(frame, 'text', command.text))
                return { matched: true, frameId: frame.id };
            }
            matches = [];
          }
          const condition = command.condition;
          const match = matches.find(
            ({ state }) =>
              condition === 'attached' ||
              (condition === 'visible' && state.visible) ||
              (condition === 'enabled' && state.visible && !state.disabled) ||
              (condition === 'clickable' && state.clickable) ||
              (condition === 'checked' && state.checked === (command.checked ?? true)) ||
              (condition === 'text' && state.text?.includes(command.text!)),
          );
          if (match) return { matched: true, ...match };
          if (
            (condition === 'detached' && !matches.length) ||
            (condition === 'hidden' && matches.every((m) => !m.state.visible))
          )
            return { matched: true };
          if (command.selector) for (const match of matches) refs.delete(match.ref);
        } catch (error) {
          checkSession();
          const code = (error as { code?: string }).code;
          // Nested reads use the wait's shorter deadline. The outer command is
          // still valid (checked above), so report an unmet wait condition.
          if (code === 'COMMAND_EXPIRED' && Date.now() >= until) break;
          if (code === 'STALE_ELEMENT' && ['detached', 'hidden'].includes(command.condition))
            return { matched: true };
          if (
            !['STALE_ELEMENT', 'PAGE_CHANGED', 'PAGE_LOADING', 'FRAME_UNAVAILABLE'].includes(
              code || '',
            )
          )
            throw error;
        }
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(100, Math.max(1, until - Date.now()))),
      );
    }
    checkSession();
    fail(
      'WAIT_TIMEOUT',
      `Condition ${command.condition} did not match within ${command.timeoutMs}ms`,
    );
  }
  if (command.op === 'back' || command.op === 'forward' || command.op === 'reload') {
    await markTask(session, 'ready');
    checkSession();
    parked = false;
    await syncTarget();
    checkSession();
    const tab = await chrome.tabs.get(session.tabId);
    checkSession();
    if (!inScope(tab, session) || !inspectable(tab)) fail('TASK_TAB_UNAVAILABLE');
    if (command.op === 'reload') await chrome.tabs.reload(tab.id!);
    else {
      const history = (await diagnosticSend({ tabId: tab.id! }, 'Page.getNavigationHistory')) as {
        currentIndex: number;
        entries: { id: number; url: string }[];
      };
      checkSession();
      const entry = history.entries[history.currentIndex + (command.op === 'back' ? -1 : 1)];
      if (!entry) fail('NO_HISTORY_ENTRY');
      if (!allowed(entry.url) || isBlockedUrl(entry.url)) fail('BLOCKED_URL');
      await diagnosticSend({ tabId: tab.id! }, 'Page.navigateToHistoryEntry', {
        entryId: entry.id,
      });
    }
    checkSession();
    invalidate();
    return { tabId: tab.id, navigating: true };
  }
  if (command.op === 'open' || command.op === 'new-tab' || command.op === 'switch-tab') {
    checkSession();
    if (command.op !== 'switch-tab' && !allowed(command.url))
      fail('UNSUPPORTED_PAGE', '只允许普通 HTTP/HTTPS 网页');
    if (command.op !== 'switch-tab') assertSiteAction(command.url, command.op);
    parked = false;
    let target;
    if (command.op === 'new-tab') {
      if (session.tabIds.length >= 8) fail('TASK_TAB_LIMIT', '单个任务最多 8 个工作标签');
      target = await chrome.tabs.create({
        windowId: session.windowId,
        url: command.url,
        active: false,
      });
      if (target.id === undefined) fail('TAB_UNAVAILABLE');
      try {
        await recordTask(session.sessionId, session.windowId, session.groupId, target.id, true);
        checkSession();
        await groupOwnedTab(session, target.id);
        checkSession();
        session.tabIds.push(target.id);
      } catch (error) {
        // This ID was just created by this call, not a user tab or a new task's target.
        await chrome.tabs.remove(target.id).catch(() => {});
        throw error;
      }
    } else {
      const tab =
        command.op === 'switch-tab'
          ? await chrome.tabs.get(command.tabId)
          : await chrome.tabs.get(session.tabId);
      checkSession();
      if (command.op === 'switch-tab') checkTabAction();
      if (!tab || tab.id === undefined || !inScope(tab, session))
        fail('TAB_NOT_GRANTED', '只能操作当前任务的 Agent 工作标签');
      if (command.op === 'switch-tab' && !inspectable(tab)) fail('UNSUPPORTED_PAGE');
      assertSiteAction(command.op === 'open' ? command.url : tab.url, command.op);
      target = command.op === 'open' ? await chrome.tabs.update(tab.id, { url: command.url }) : tab;
    }
    if (!target) fail('TAB_UNAVAILABLE');
    checkSession();
    if (target.id === undefined) fail('TAB_UNAVAILABLE');
    session.tabId = target.id;
    invalidate();
    publish();
    await syncTarget();
    checkSession();
    await markTask(session, 'ready');
    checkSession();
    return {
      tabId: target.id,
      url: command.op === 'switch-tab' ? target.url : command.url,
      navigating: command.op !== 'switch-tab',
    };
  }
  parked = false;
  await syncTarget();
  checkSession();
  if (!grant) fail('NO_CONTROLLABLE_TAB', '当前页不可操作；可用 open 打开普通网站，无需再次授权');
  await chrome.action.setBadgeText({ text: translate(workerLocale(), 'browserBadge') });
  await markTask(session, 'ready');
  checkSession();
  const lease = grant;
  const startGeneration = generation;
  const downloadRevision = command.op === 'download-file' ? siteAccessRevision() : undefined;
  let inputAcknowledged = false;
  const check = () => {
    checkSession();
    if (Date.now() > deadline) fail('COMMAND_EXPIRED');
    if (grant !== lease) stopped('grant_changed');
    if (command.op === 'download-file') {
      if (!options?.beforeInput || downloadRevision !== siteAccessRevision())
        fail('DOWNLOAD_DISABLED');
      options.beforeInput();
    }
    if (generation !== startGeneration) fail('PAGE_CHANGED', '页面已变化，请重新 snapshot');
  };
  async function cdp<M extends keyof CdpResults>(
    method: M,
    params: Record<string, unknown> = {},
  ): Promise<CdpResults[M]> {
    if (method === 'Input.dispatchMouseEvent')
      return (await dispatchPointer(params, check, sendCdp, (action, point, moving) =>
        showCursor(action, point, false, true, moving),
      )) as CdpResults[M];
    return sendCdp(method, params);
  }
  async function sendCdp<M extends keyof CdpResults>(
    method: M,
    params: Record<string, unknown> = {},
  ): Promise<CdpResults[M]> {
    check();
    const tab = await chrome.tabs.get(lease.id);
    check();
    if (!inScope(tab, session) || tab.id !== session?.tabId || !inspectable(tab)) {
      invalidate();
      refreshTaskTarget();
      fail('PAGE_CHANGED');
    }
    if (tab.url !== lease.url) {
      invalidate();
      fail('PAGE_CHANGED', '页面已变化，请重新 snapshot');
    }
    if (method === 'Input.dispatchMouseEvent') {
      await assertPointPermissions(
        actionCdp,
        { x: Number(params.x), y: Number(params.y) },
        (frame) =>
          assertSiteAction(frame.url, params.type === 'mouseWheel' ? 'scroll' : command.op),
      );
      check();
    }
    const result = await actionCdp(method, params);
    check();
    return result as CdpResults[M];
  }
  async function actionCdp(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<any> {
    check();
    // While the owner's in-page confirmation is pending on this tab, no Agent input
    // reaches it: any click on the card must come from the user. Every Input.*
    // command, including those from sendCdp and dispatchPointer, passes here.
    if (method.startsWith('Input.') && sensitiveAuth.hasPending(lease.id))
      fail('SENSITIVE_INPUT', 'Owner confirmation pending on this page; Agent input is paused');
    const tab = await chrome.tabs.get(lease.id);
    check();
    if (!inScope(tab, session) || !inspectable(tab) || tab.url !== lease.url) fail('PAGE_CHANGED');
    assertSiteAction(tab.url, command.op);
    if (sessionId && frameSessions().get(sessionId)?.tabId !== lease.id) fail('FRAME_UNAVAILABLE');
    if (dialog) fail('DIALOG_OPEN', `${dialog.type}: ${dialog.message}; use dialog`);
    if (method === 'Input.insertText') {
      // Text goes to the focused frame; unrelated hidden frames must not block it.
      await assertInputFrames(actionCdp, (frame) => assertSiteAction(frame.url, command.op));
      check();
    }
    const target = { tabId: lease.id, ...(sessionId ? { sessionId } : {}) };
    const result = await boundedCdp(async () => {
      if (
        command.op === 'click-and-copy' &&
        method === 'Input.dispatchMouseEvent' &&
        params.type === 'mousePressed'
      )
        options?.beforeInput?.();
      // An owner-allowed secret is written into its element directly (#68), not
      // via Input.insertText; it must pass the same last-moment input gate.
      const sensitiveWrite =
        method === 'Runtime.callFunctionOn' &&
        (params.arguments as Array<{ value?: unknown }> | undefined)?.[0]?.value ===
          'write-sensitive';
      if (method === 'Input.insertText' || sensitiveWrite) {
        options?.beforeInput?.();
        if (checkpoint) {
          checkpoint.validate();
          if (checkpoint.stage !== 'commit' || checkpoint.consumed) fail('STOPPED');
          checkpoint.consumed = true;
        }
      }
      const value = await diagnosticSend(target, method, params);
      if (
        (command.op === 'click' &&
          method === 'Input.dispatchMouseEvent' &&
          params.type === 'mouseReleased') ||
        (command.op === 'keypress' &&
          command.key === 'Enter' &&
          method === 'Input.dispatchKeyEvent' &&
          params.type === 'keyDown' &&
          params.key === 'Enter')
      )
        inputAcknowledged = true;
      return value;
    }, check);
    check();
    return result;
  }
  async function showCursor(
    action: string,
    point: Partial<Point> = {},
    waitForArrival = false,
    nativePoint = false,
    moving = false,
  ) {
    // Visual feedback is best-effort; it must not retry or change a browser action.
    try {
      if (!cursor || cursor.lease !== lease) {
        const { frameTree } = await cdp('Page.getFrameTree');
        const { executionContextId } = await cdp('Page.createIsolatedWorld', {
          frameId: frameTree.frame.id,
          worldName: 'coco-visual-cursor',
        });
        cursor = {
          lease,
          tabId: lease.id,
          contextId: executionContextId,
          owner: crypto.randomUUID(),
        };
      }
      const response = await cdp('Runtime.evaluate', {
        contextId: cursor.contextId,
        expression: cursorExpression({
          action,
          owner: cursor.owner,
          ...point,
          waitForArrival,
          nativePoint,
          moving,
        }),
        awaitPromise: true,
        returnByValue: true,
        timeout: 750,
      });
      if (response.exceptionDetails) return false;
      return true;
    } catch {
      check();
      return false;
    }
  }
  async function preview(action: string, point: Point) {
    // Wait for a bounded, cancellable movement acknowledgement, not a fixed sleep.
    // First appearance, same-position actions and reduced motion resolve immediately.
    await showCursor(action, point, true);
    check();
  }
  if (command.op === 'network-stop') {
    stopNetworkObservation();
    return { observing: false };
  }
  if (command.op === 'network-start') {
    return serial(async () => {
      check();
      if (!networkAllowed) fail('NETWORK_DISABLED', 'Enable network observation in Settings');
      const existing = activeNetworkObservation();
      if (existing) return { observing: true, origin: existing.origin };
      const origin = pageOrigin(lease.url);
      if (!origin) fail('UNSUPPORTED_PAGE');
      const revision = siteAccessRevision();
      const captureRevision = networkRevision;
      const frame = (await actionCdp('Page.getFrameTree')).frameTree?.frame;
      if (!frame?.id || pageOrigin(frame.url) !== origin) fail('PAGE_CHANGED');
      const observation = new NetworkObservation(
        lease.id,
        origin,
        frame.id,
        revision,
        (url) => siteAccessMode(url) === 'interactive',
      );
      try {
        await actionCdp('Network.enable', NETWORK_BODY_BUFFERS);
        // Stop, permission changes or a page replacement can race the CDP reply.
        check();
        if (
          !networkAllowed ||
          revision !== siteAccessRevision() ||
          captureRevision !== networkRevision ||
          pageOrigin(lease.url) !== origin
        )
          fail('NETWORK_SCOPE_CHANGED', 'Network observation scope changed before it started');
      } catch (error) {
        if (grant === lease && !networkObservation)
          await withDeadline(
            diagnosticSend({ tabId: lease.id }, 'Network.enable', NETWORK_TIMING_BUFFERS),
            1500,
            'Restore network timing buffers',
          ).catch(() => {});
        throw error;
      }
      networkObservation = observation;
      networkTimer = setTimeout(stopNetworkObservation, observation.expiresAt - Date.now());
      publish();
      return { observing: true, origin };
    });
  }
  if (command.op === 'network-requests' || command.op === 'network-read') {
    const observation = activeNetworkObservation();
    if (!observation) fail('NETWORK_INACTIVE', 'Start observation before the relevant request');
    const validate = () => {
      check();
      if (activeNetworkObservation() !== observation)
        fail('NETWORK_SCOPE_CHANGED', 'Network observation ended before results were returned');
    };
    const getBody = async (requestId: string) => {
      validate();
      const value = await actionCdp('Network.getResponseBody', { requestId });
      validate();
      return value;
    };
    const result =
      command.op === 'network-read'
        ? await observation.read(command.id, command.fields, command.offset, getBody)
        : await observation.list(command.path, command.contains, getBody);
    validate();
    return result;
  }
  const actions = new PageActions({
    send: actionCdp,
    mouse: (params) => cdp('Input.dispatchMouseEvent', params),
    check,
    preview,
    refs,
    generation: startGeneration,
    dragData: () => dragData,
    tabId: lease.id,
    ...(checkpoint
      ? {
          onInputPrepared: (state: unknown, focused = false) => {
            checkpoint.validate();
            if (
              checkpoint.stage !== 'prepare' ||
              checkpoint.inputFocused ||
              (checkpoint.inputState !== undefined && !focused)
            )
              fail('INPUT_NOT_PREPARED');
            checkpoint.inputState = state;
            checkpoint.inputFocused = focused;
          },
        }
      : {}),
  });
  if (command.op === 'download-file') {
    check();
    const { frame, objectId } = await actions.resolve(command.ref);
    if (frame.parentId || frame.sessionId || frame.url !== lease.url) fail('DOWNLOAD_UNAVAILABLE');
    await actions.assertEnabled(command.ref);
    await actions.point({ ref: command.ref }, false);
    let target = objectId;
    if (command.mode === 'link') {
      const { node } = await actionCdp('DOM.describeNode', { objectId });
      const { executionContextId } = await actionCdp('Page.createIsolatedWorld', {
        frameId: frame.id,
      });
      const { object } = await actionCdp('DOM.resolveNode', {
        backendNodeId: node.backendNodeId,
        executionContextId,
        objectGroup: 'coco-browser',
      });
      if (!object?.objectId) fail('STALE_ELEMENT');
      target = object.objectId;
    }
    return exportSpreadsheet(
      command.mode,
      lease.id,
      frame.id,
      lease.url,
      target,
      actionCdp,
      () => actions.click({ ref: command.ref }),
      check,
      // Interception must be released even after Stop or expiry, so its
      // commands bypass the action checks. Scoped to this tab's main target.
      (method, params) => diagnosticSend({ tabId: lease.id }, method, params),
      deadline,
    );
  }
  let readiness:
    Awaited<ReturnType<typeof waitForStablePage>> | { status: string; note: string } | undefined;
  if (['snapshot', 'observe', 'find', 'inspect', 'wait-for-page'].includes(command.op)) {
    const target =
      command.op === 'wait-for-page' && (command.ref || command.x !== undefined)
        ? command
        : pendingScroll;
    try {
      readiness = await waitForStablePage({
        probe: () => actions.readiness(target),
        network: (frames) => networkActivity.sample(frames),
        check,
        timeoutMs: command.op === 'wait-for-page' ? command.timeoutMs : 4000,
        minWaitMs: command.op === 'wait-for-page' ? 1000 : 350,
        boundaryGrace: !!pendingScroll,
      });
    } catch (error) {
      check();
      const code = (error as { code?: string }).code;
      if (
        ['STOPPED', 'PAGE_CHANGED', 'COMMAND_EXPIRED', 'BLOCKED_URL', 'SENSITIVE_INPUT'].includes(
          code || '',
        )
      )
        throw error;
      readiness = {
        status: 'unavailable',
        note: 'Could not establish content stability; inspect the returned evidence or use wait-for-page. No input was replayed.',
      };
    }
    pendingScroll = undefined;
  }
  async function snapshot(interactiveOnly: boolean, viewportOnly = true) {
    return actions.snapshot(
      interactiveOnly,
      [
        `URL: ${lease.url}`,
        `Title: ${lease.title}`,
        `Tab: ${lease.id}`,
        'Scope: selected Agent work tab and its permitted frames. Coordinates use the top viewport in CSS pixels.',
      ],
      viewportOnly,
    );
  }
  async function screenshot() {
    try {
      if (cursor) await showCursor('hide');
      const frames = await collectFrames(actionCdp);
      check();
      if (frames.some((frame) => !frameAllowed(frame)))
        fail(
          'BLOCKED_FRAME',
          'A restricted frame is visible; a whole-page screenshot is not permitted',
        );
      const result = await cdp('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      // Leave room for AX text and the JSON envelope under the bridge's 8 MiB limit.
      if (result.data.length > 7_000_000)
        fail('SCREENSHOT_TOO_LARGE', '截图过大，请缩小浏览器窗口后重新观察');
      // Also validate the active target after capture; never return a different tab's pixels.
      const layout = await cdp('Page.getLayoutMetrics');
      if ((await collectFrames(actionCdp)).some((frame) => !frameAllowed(frame)))
        fail('BLOCKED_FRAME');
      return { ...result, layout };
    } finally {
      if (cursor && control === session && grant === lease)
        await showCursor('restore').catch(() => {});
    }
  }
  if (command.op === 'snapshot' || command.op === 'wait-for-page') {
    const result = await snapshot(
      command.op === 'snapshot' ? command.interactive : false,
      command.op === 'snapshot' ? command.viewport : true,
    );
    if (command.op === 'snapshot' && !command.viewport) return { ...result, readiness };
    const { cssLayoutViewport: v, cssContentSize: content } = await cdp('Page.getLayoutMetrics');
    return {
      ...result,
      readiness,
      tabId: lease.id,
      url: lease.url,
      title: lease.title,
      pageVersion: browserPageVersion(),
      viewport: {
        width: v.clientWidth,
        height: v.clientHeight,
        scrollX: v.pageX,
        scrollY: v.pageY,
        contentHeight: content.height,
        remainingBelow: Math.max(0, content.height - v.pageY - v.clientHeight),
      },
    };
  }
  if (command.op === 'screenshot')
    return screenshotAttachment((await boundedCdp(screenshot, check)).data);
  if (command.op === 'observe') {
    const tab = await chrome.tabs.get(lease.id);
    check();
    if (tab.status === 'loading' || tab.pendingUrl)
      fail('PAGE_LOADING', '页面正在加载；稍后重新 observe，不要重放之前的操作');
    const { frameTree } = await cdp('Page.getFrameTree');
    const { executionContextId } = await cdp('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'coco-observation',
    });
    // A local read-only probe, not a remotely callable arbitrary evaluation tool.
    const state = await cdp('Runtime.evaluate', {
      contextId: executionContextId,
      expression:
        '({readyState:document.readyState,width:innerWidth,height:innerHeight,scrollX,scrollY,dpr:devicePixelRatio})',
      returnByValue: true,
      timeout: 500,
    });
    const viewport = state.result?.value as
      | {
          readyState: string;
          width: number;
          height: number;
          scrollX: number;
          scrollY: number;
          dpr: number;
        }
      | undefined;
    if (state.exceptionDetails || !viewport || !Number.isFinite(viewport.width))
      fail('OBSERVATION_UNAVAILABLE');
    if (viewport.readyState === 'loading') fail('PAGE_LOADING');
    const startedAt = new Date().toISOString();
    try {
      const page = await snapshot(command.interactive);
      const { data, layout } = await boundedCdp(screenshot, check);
      const fresh = await chrome.tabs.get(lease.id);
      check();
      if (fresh.status === 'loading' || fresh.pendingUrl) fail('PAGE_LOADING');
      return {
        observationId: crypto.randomUUID(),
        tabId: lease.id,
        url: lease.url,
        title: lease.title,
        pageVersion: `${session.sessionId}:${startGeneration}`,
        startedAt,
        capturedAt: new Date().toISOString(),
        viewport: {
          ...viewport,
          scrollX: layout.cssLayoutViewport.pageX,
          scrollY: layout.cssLayoutViewport.pageY,
          contentHeight: layout.cssContentSize.height,
          remainingBelow: Math.max(
            0,
            layout.cssContentSize.height -
              layout.cssLayoutViewport.pageY -
              layout.cssLayoutViewport.clientHeight,
          ),
        },
        ...page,
        readiness,
        screenshot: screenshotAttachment(data),
      };
    } catch (error) {
      // An incomplete observation must not leave a usable new ref set behind.
      refs.clear();
      throw error;
    }
  }
  dragData = null;

  try {
    const result =
      checkpoint && (command.op === 'fill' || command.op === 'type')
        ? checkpoint.stage === 'prepare'
          ? await actions.prepareInput(command)
          : await actions.commitInput(command, undefined, checkpoint.inputState)
        : await actions.run(command);
    if (command.op === 'scroll') pendingScroll = { ref: command.ref, x: command.x, y: command.y };
    else if (!['find', 'inspect', 'frames'].includes(command.op)) pendingScroll = undefined;
    return readiness ? { ...result, readiness } : result;
  } catch (error) {
    // Click/Enter may navigate before CDP's post-dispatch check runs.
    // Report acknowledged input, without replaying it on the new page.
    // Changes before mouseReleased, unacknowledged input and revoked control
    // retain their original errors.
    if (!inputAcknowledged || (error as { code?: string }).code !== 'PAGE_CHANGED') throw error;
    checkSession();
    const tab = await chrome.tabs.get(lease.id);
    checkSession();
    if (
      grant !== lease ||
      !inScope(tab, session) ||
      tab.id !== session.tabId ||
      !inspectable(tab) ||
      isBlockedUrl(tab.url)
    )
      throw error;
    return { done: true, navigating: true, needsObservation: true, tabId: tab.id, url: tab.url };
  }
}

function boundedCdp<T>(work: () => Promise<T>, check: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      try {
        check();
        if (dialog) fail('DIALOG_OPEN', `${dialog.type}: ${dialog.message}; use dialog`);
      } catch (error) {
        clearInterval(timer);
        reject(error);
      }
    }, 50);
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          clearInterval(timer);
          resolve(value);
        },
        (error) => {
          clearInterval(timer);
          reject(error);
        },
      );
  });
}
