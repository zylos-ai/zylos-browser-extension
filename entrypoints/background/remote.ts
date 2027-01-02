import {
  UPLOAD_CAPABILITY,
  UploadChannel,
  setUploadChannel,
  uploadChannel,
} from '../../utils/upload-transport';
import { extensionBuild, extensionVersion } from '../../utils/extension-build';
import {
  LANGUAGE_STORAGE_KEY,
  setWorkerLanguage,
  panelErrorMessage,
  workerLocale,
} from '../../utils/i18n';
import { formatTaskNotice, type TaskNotice } from '../../utils/task-notice';
import {
  CONTROL_RECOVERY_CAPABILITY,
  RECOVERY_FRAME_SELECTION_CAPABILITY,
  turnEndReason,
  type TurnEndReason,
} from '../../utils/control-loss';
import {
  DIAGNOSTICS_CAPABILITY,
  detailedContext,
  currentDetailedTaskGeneration,
  diagnosticsEnabled,
  diagnosticsConsent,
  diagnosticsEpoch,
  acceptPanelDiagnostic,
  recordLifecycle,
  startDiagnosticTask,
  endDiagnosticTask,
  startDiagnosticOperation,
  endDiagnosticOperation,
  diagnosticRequest,
  diagnosticStorage,
  expireDiagnostics,
  getDiagnostics,
  initializeDiagnostics,
  recordDiagnostic,
  recordStartupMark,
  setDiagnosticsEnabled,
} from '../../utils/diagnostics';
import { installRuntimeDiagnostics } from '../../utils/diagnostics-runtime';
import { DetailedCapture, serializeDetail } from '../../utils/detailed-diagnostics';
import { DetailedSharing } from '../../utils/detailed-sharing';
import { installDetailedRuntime } from '../../utils/detailed-runtime';
import { IncidentCapture } from '../../utils/incident-bundle';
import {
  AGENT_TASK_CURRENT_TAB_CAPABILITY,
  AGENT_TASK_START_CAPABILITY,
  TaskStartLedger,
  captureStartTab,
  taskStartSchema,
  taskStartError,
  waitForTaskPage,
} from '../../utils/agent-task-start';
import {
  AGENT_TASK_PAGE_CAPABILITY,
  TaskPageRecord,
  resolveTaskPage,
  summarizeTaskPage,
  taskPagesSchema,
} from '../../utils/task-pages';
import {
  AGENT_TASK_APPEND_CAPABILITY,
  planTaskAppend,
  taskAppendError,
  taskAppendSchema,
  type TaskAppend,
  type TaskAppendResult,
} from '../../utils/agent-task-append';
import {
  configureCdpDiagnostics,
  refreshCdpDiagnostics,
} from '../../utils/automation/cdp-diagnostics';
import { safeError, type StartupMark } from '../../utils/diagnostics-schema';
import {
  currentSiteDocument,
  sameCurrentSite,
  type CurrentSiteTarget,
} from '../../utils/current-site-access';
import { otpSecrets, passwordSecrets } from '../../utils/otp-secrets';
import { pageUrl } from '../../utils/site-rules';
import {
  initializeSiteAccess,
  siteAccessState,
  siteAccessMode,
  siteAccessSetting,
  siteLegacyOtpAccess,
  siteAccessRevision,
  siteOtpAllowed,
  sitePasswordAllowed,
  SiteAccessDenied,
  grantSiteAccess,
  revokeSiteAccess,
  grantSiteCredential,
  revokeSiteCredential,
  clearSiteAccess,
  updateDefaultSiteRule,
} from '../../utils/site-access';
import {
  MAX_TIMER_MS,
  agentStartBinding,
  agentStartGrantLive,
  clearAgentStartGrant,
  createAgentStartGrant,
  loadAgentStartGrant,
  saveAgentStartGrant,
  type AgentStartGrant,
} from '../../utils/agent-start-grant';
// Extension-owned conversations: request Agent decisions, execute locally, and
// return observations over the authenticated Remote connection.
import { captureCurrentPage, clearPageContexts, forgetPageContext } from '../../utils/page-context';
import {
  completeTask,
  lastControlEndReason,
  createTask,
  abortControlRecovery,
  configureControlRecovery,
  revokeAutomaticRemoval,
  currentControl,
  currentGrant,
  diagnosticNavigationRevision,
  browserPageVersion,
  controlLossRevision,
  sensitiveTargetState,
  initializeExecutor,
  networkObservationState,
  setNetworkObservationAllowed,
  stopNetworkObservation,
  onState,
  release,
  revealTask,
} from '../../utils/automation/executor';
import { recoverTasks } from '../../utils/automation/task-lifecycle';
import { isPanelSender } from '../../utils/messages';
import {
  CHAT_LOG_CAP,
  BROWSER_ID_RE,
  INSTANCE_CAPABILITY,
  INTERRUPT_CAPABILITY,
  RESUME_CAPABILITY,
  RECOVERY_WINDOW_MS,
  REMOTE_BROWSER_ID_KEY,
  REMOTE_CHAT_LOG_KEY,
  REMOTE_CONFIG_KEY,
  REMOTE_KEY_PROTO_PREFIX,
  REMOTE_SUBPROTOCOL,
  chatEntrySchema,
  initialRemoteState,
  keyIdOf,
  relayFrameSchema,
  relayHostOf,
  remoteConfigSchema,
  remoteRequestSchema,
  type ChatEntry,
  type RemoteConfig,
  type RemoteState,
} from '../../utils/remote';
import { IdempotencyCache, REMOTE_CAPABILITIES, dispatch } from '../../utils/browser-actions';
import { z } from 'zod';
import { ToolActivity } from '../../utils/tool-activity';
import { LivePreview } from '../../utils/automation/live-preview';
import { BrowserLoop } from '../../utils/browser-loop';
import { runBrowserRound } from '../../utils/browser-round';
import {
  AGENT_MESSAGE_CAPABILITY,
  STEER_CAPABILITY,
  messageText,
  messageAttachments,
} from '../../utils/agent-message';
import {
  ATTACHMENT_CAPABILITY,
  attachmentSelection,
  storedAttachments,
  pruneImagePreviews,
} from '../../utils/attachments';

import {
  AGENT_ACTIVITY_CAPABILITY,
  AGENT_HISTORY_CAPABILITY,
  appendAgentEvents,
  pruneAgentHistory,
} from '../../utils/agent-activity';
import {
  WORKSPACE_URL_KEY,
  buildWorkspaceUrl,
  normalizeWorkspaceUrl,
  resolveWorkspaceUrl,
  workspaceEnvs,
} from '../../utils/workspace/config';
import { TokenStore, chromeLocalStorage } from '../../utils/workspace/token-store';
import { platformHint, platformLabel, readPlatformHint } from '../../utils/platform-hint';
import { WorkspaceApi } from '../../utils/workspace/api';
import {
  WorkspaceConnector,
  queuedRelayClear,
  queuedRelayWrite,
} from '../../utils/workspace/connector';
import {
  signIn as workspaceSignIn,
  signOut as workspaceSignOut,
} from '../../utils/workspace/sign-in';
import { credentialNote, inlineConfirmNote } from '../../utils/otp-instructions';
import {
  SITE_GRANT_MINUTES,
  isSiteGrantDuration,
  originOf,
  sensitiveAuth,
  type AuthRequest,
} from '../../utils/sensitive-auth';
import { SENSITIVE_BAR_MESSAGE, barSpec } from '../../utils/sensitive-bar';
import {
  CONFIRMATION_READ,
  showSensitivePopup,
  hideSensitivePopup,
  isConfirmationSender,
} from '../../utils/sensitive-popup';
import type { SensitiveConfirm } from '../../utils/automation/page-actions';

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
const KEEPALIVE_ALARM = 'remote-keepalive';
const HANDSHAKE_TIMEOUT_MS = 10000;
// Three missed 17s relay heartbeats plus scheduling/network jitter.
const TRANSPORT_STALE_MS = 60_000;
// An edge that accepts TCP but never answers the upgrade must not pin CONNECTING.
const TRANSPORT_CONNECT_MS = 15_000;

export function startRemoteBackground() {
  installRuntimeDiagnostics(({ event, ...metadata }) =>
    recordLifecycle(event, { ...metadata, source: 'background' }),
  );
  initializeExecutor();
  const preview = new LivePreview();
  const state: RemoteState = { ...initialRemoteState, chat: [] };
  // OS/arch/browser version hint for the Agent's connection list and the panel
  // (no permission needed). The navigator part is known at once; getPlatformInfo
  // adds the architecture before the first relay hello in practice.
  let platform = platformHint();
  state.platformLabel = platformLabel(platform) || undefined;
  void readPlatformHint().then((hint) => {
    platform = hint;
    state.platformLabel = platformLabel(hint) || undefined;
    publish();
  });
  let config: RemoteConfig = remoteConfigSchema.parse({});
  // Values every diagnostics path must redact: the connection Key plus owner-allowed
  // codes and passwords the Agent entered (#54, #68).
  const diagnosticSecrets = () => [config.key, ...otpSecrets(), ...passwordSecrets()];
  let siteExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let siteExpiry = 0;
  let socket: WebSocket | null = null;
  let generation = 0; // bumps on every (re)connect so stale socket handlers go inert
  let backoff = BACKOFF_MIN_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const idem = new IdempotencyCache();
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  let lastInboundAt = 0;
  let lastOutboundAt = 0;
  const workerStartedAt = Date.now();
  // Only the first connection of a worker is a startup milestone.
  let firstTransportOpen = false;
  let firstTransportReady = false;
  function transportMetadata() {
    const now = Date.now();
    return {
      generation,
      workerUptimeMs: Math.max(0, now - workerStartedAt),
      ...(lastInboundAt ? { inboundAgeMs: Math.max(0, now - lastInboundAt) } : {}),
      ...(lastOutboundAt ? { outboundAgeMs: Math.max(0, now - lastOutboundAt) } : {}),
    };
  }
  function transportTimer(
    timer: 'freshness' | 'connect' | 'reconnect' | 'handshake' | 'recovery',
    delay: number,
    callback: () => void,
  ) {
    const scheduledAt = Date.now() + delay;
    return setTimeout(() => {
      const firedAt = Date.now();
      recordLifecycle('transport-timer', {
        ...transportMetadata(),
        timer,
        scheduledAt,
        firedAt,
        delayMs: Math.max(0, firedAt - scheduledAt),
      });
      callback();
    }, delay);
  }
  let connectStartedAt = 0;
  let expireTransport: ((code: 'HEARTBEAT_TIMEOUT' | 'CONNECT_TIMEOUT') => void) | undefined;
  let loopReady = false;
  let controlRecoveryReady = false;
  let frameSelectionReady = false;
  let closedShadowReady = false;
  let childFramesReady = false;
  let attachmentsReady = false;
  // Bind one export attempt to each new task on its existing connection.
  // Revoked or interrupted tasks cannot transfer that attempt to another task.
  let downloadGrant:
    | { taskId: string; recipient: string; revision: number; loss: number; attempted: boolean }
    | undefined;
  function bindTaskDownload(taskId: string) {
    downloadGrant =
      attachmentsReady && state.connected
        ? {
            taskId,
            recipient: siteConnection(),
            revision: siteAccessRevision(),
            loss: controlLossRevision(),
            attempted: false,
          }
        : undefined;
  }
  const downloadDelivery = new WeakMap<object, () => boolean>();
  // A download result that will not reach the Agent: tell Remote to delete its
  // completed upload now instead of after the unclaimed-upload TTL.
  const discardUnsent = (result: unknown) => {
    const uploadId = (result as { file?: { uploadId?: unknown } } | undefined)?.file?.uploadId;
    if (typeof uploadId === 'string')
      send({ type: 'upload-abort', uploadId, reason: 'not-delivered' });
  };
  const canDownload = (taskId: string | undefined) =>
    !!downloadGrant &&
    taskId === downloadGrant.taskId &&
    downloadGrant.recipient === siteConnection() &&
    state.connected &&
    attachmentsReady &&
    !stopTaskPromise &&
    !config.paused &&
    downloadGrant.revision === siteAccessRevision() &&
    downloadGrant.loss === controlLossRevision();

  let interruptReady = false;
  let sendingChat = false;
  // Persisted owner consent for Agent-started tasks; undefined means not allowed.
  let agentStartGrant: AgentStartGrant | undefined;
  let agentStartTimer: ReturnType<typeof setTimeout> | undefined;
  function compatibilityEnabled() {
    const control = currentControl();
    return !!(
      config.compatibilityEnabled &&
      state.connected &&
      loop?.active &&
      control &&
      control.phase !== 'finished'
    );
  }
  let agentStartRevision = 0;
  let agentStartedTask: string | undefined;
  let agentStartPending = false;
  let agentStartReady = false;
  let taskAppendReady = false;
  // First delivery of each append ID whose save is still in flight.
  const appendsInFlight = new Map<string, Promise<TaskAppendResult>>();
  const taskStarts = new TaskStartLedger();
  // Pages operated by agent-started tasks, per conversation (#55).
  const taskPages = new TaskPageRecord();
  let taskPageOwner: { taskId: string; binding: string; conversation: string } | undefined;
  /** Records the tab the current agent-started task just operated, if it named a conversation. */
  function noteTaskPage() {
    const owner = taskPageOwner;
    const tabId = currentGrant()?.id;
    if (!owner || loop.taskId !== owner.taskId || tabId === undefined) return;
    void taskPages.note(owner.binding, owner.conversation, tabId);
  }
  let panelMutations: Promise<unknown> = Promise.resolve();
  /** Serialize a connection-changing transaction with the panel's consent mutations. */
  function mutate<T>(run: () => Promise<T>): Promise<T> {
    const pending = panelMutations.catch(() => {}).then(run);
    panelMutations = pending;
    return pending;
  }
  // ---------------------------------------------------------------- workspace
  // OpenMax Workspace mode: obtains relay URL + Key and writes them through the
  // same remote config path as the manual form. Tokens never leave this worker.
  let workspaceUrl = buildWorkspaceUrl();
  const workspaceTokens = new TokenStore({
    storage: chromeLocalStorage,
    fetch: (...args) => fetch(...args),
    baseUrl: () => workspaceUrl,
    onStatus: (status) => void workspace.setAuth(status),
  });
  const workspaceApi = new WorkspaceApi({
    tokens: workspaceTokens,
    fetch: (...args) => fetch(...args),
    baseUrl: () => workspaceUrl,
  });
  const relayMatches = (relayUrl: string, localKeyId: string) =>
    !!config.key && config.relayUrl === relayUrl && state.keyId === localKeyId;
  // Browser name the relay last received on this socket (hello or browser-name frame).
  let sentBrowserName: string | undefined;
  // After a worker restart the hello can go out before the Workspace record is
  // restored; once both the relay is ready and the record is loaded, catch up.
  function syncBrowserName() {
    if (!state.connected) return;
    const browserName = workspace.relayBrowserName();
    if (!browserName || browserName === sentBrowserName) return;
    sentBrowserName = browserName;
    sendRaw({ type: 'browser-name', browserName });
  }
  const workspace = new WorkspaceConnector({
    api: workspaceApi,
    storage: chromeLocalStorage,
    authStatus: () => workspaceTokens.status(),
    baseUrl: () => workspaceUrl,
    browserId: () => state.browserId,
    applyRelay: queuedRelayWrite(mutate, saveConnection, () => state.keyId),
    keyIdOf,
    clearRelay: queuedRelayClear(
      mutate,
      (relayUrl) => saveConnection(relayUrl, '', true),
      relayMatches,
    ),
    relayMatches,
    relayConnected: () => state.connected,
    // Old relays ignore this frame; a closed socket reports the name in the next hello.
    onBrowserName: () => syncBrowserName(),
    publish: () => publish(),
  });
  let stopTaskPromise: Promise<void> | undefined;
  let pendingStop: { taskId: string; resolve: (ok: boolean) => void } | undefined;
  let chatRevision = 0;
  let loop: BrowserLoop;
  let incidents: IncidentCapture | undefined;
  const sharing = new DetailedSharing(() => publish());
  const detailed = new DetailedCapture(
    (reason) => {
      sharing.revoke();
      if (reason === 'changed' || reason === 'capture-expired') incidents?.clear();
      refreshCdpDiagnostics();
      publish();
    },
    () => diagnosticSecrets(),
  );
  const shareContext = () => ({
    ...detailed.exportContext(),
    generation,
    recipient: config.relayUrl,
    connected: state.connected && loopReady && socket?.readyState === WebSocket.OPEN,
  });
  const incidentRuntime = () => {
    const control = currentControl();
    return {
      connected: state.connected,
      control: !!control,
      granted: !!currentGrant(),
      scope: !control
        ? ('none' as const)
        : control.borrowedTabId === control.tabId
          ? ('borrowed' as const)
          : ('owned' as const),
      groupReference:
        control && control.groupId !== null ? ('assigned' as const) : ('none' as const),
    };
  };
  incidents = new IncidentCapture(
    () => {
      const consent = detailed.state().consent;
      return consent
        ? {
            consent,
            generation: currentDetailedTaskGeneration(),
            navigation: diagnosticNavigationRevision(),
            tabId: currentControl()?.tabId,
          }
        : { consent: '', generation: 0, navigation: 0 };
    },
    incidentRuntime,
    () => {
      const token = detailed.state().consent;
      if (token)
        detailed.freeze(token, incidents!.bundle(detailed.preview(token), incidentRuntime()));
    },
  );
  const incidentPreview = (consent: string) =>
    detailed.frozenPreview(consent) ??
    incidents!.bundle(detailed.preview(consent), incidentRuntime());
  configureCdpDiagnostics({
    capture: () => {
      const token = detailed.state().consent;
      return token
        ? { token, context: detailedContext(), generation: currentDetailedTaskGeneration() }
        : undefined;
    },
    valid: (lease) =>
      detailed.valid(lease.token) && lease.generation === currentDetailedTaskGeneration(),
    emit: (lease, event) => {
      detailed.append(lease.token, 'background', event, lease.context);
    },
    secrets: () => diagnosticSecrets(),
    incident: (context, reason) => {
      incidents?.trigger(context, 'debugger-detach', reason);
    },
  });
  installDetailedRuntime(
    (event) => detailed.append(detailed.state().consent, 'background', event, detailedContext()),
    () => detailed.state().enabled,
    () => diagnosticSecrets(),
  );
  const runtimeEpoch = crypto.randomUUID();
  let resumeReady = false;
  let recoveryWindowMs = RECOVERY_WINDOW_MS;
  let recoveryDeadline = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryNoticeRevision = 0;
  function setRecovery(value: RemoteState['recovery']) {
    if (value !== state.recovery)
      recordLifecycle('transport-recovery', { ...transportMetadata(), phase: value ?? 'cleared' });
    clearTimeout(recoveryNoticeTimer);
    const revision = ++recoveryNoticeRevision;
    state.recovery = value;
    if (value === 'restored')
      recoveryNoticeTimer = setTimeout(() => {
        if (revision !== recoveryNoticeRevision || state.recovery !== 'restored') return;
        state.recovery = undefined;
        publish();
      }, 3000);
  }
  let reconnectBlocked = false;
  let freshRecoveryAttempted = false;
  const transportWaiters = new Set<() => void>();
  const outbox = new Map<string, Record<string, unknown>>();
  let helloResume:
    | {
        taskId: string;
        requestId?: string;
        round?: number;
        phase: 'waiting' | 'executing' | 'terminal';
      }
    | undefined;

  function wakeTransport() {
    for (const wake of transportWaiters) wake();
    transportWaiters.clear();
  }
  async function waitForTransport(assertActive: () => void) {
    assertActive();
    while (!state.connected) {
      if (!recoveryDeadline || Date.now() >= recoveryDeadline)
        throw Object.assign(new Error('Task transport unavailable'), { code: 'STOPPED' });
      await new Promise<void>((resolve) => transportWaiters.add(resolve));
      assertActive();
    }
  }
  function resumeDescriptor() {
    const terminal = [...outbox.values()].find((frame) => frame.type === 'agent-turn-end');
    const taskId = loop?.taskId ?? (terminal?.taskId as string | undefined);
    if (!taskId) return undefined;
    return {
      taskId,
      ...(loop?.currentRequestId ? { requestId: loop.currentRequestId, round: loop.round } : {}),
      phase: !loop?.active
        ? ('terminal' as const)
        : loop.pendingId
          ? ('waiting' as const)
          : ('executing' as const),
    };
  }
  function completionPending() {
    return !loop?.active && [...outbox.values()].some((frame) => frame.type === 'agent-turn-end');
  }
  function failRecovery(error = 'ui.error.taskRecoveryFailed') {
    const taskId = resumeDescriptor()?.taskId;
    clearTimeout(recoveryTimer);
    recoveryDeadline = 0;
    setRecovery('failed');
    state.error = error;
    if (loop.active) cancelLoop('interrupted', false, 'transport_lost');
    outbox.clear();
    wakeTransport();
    preview.finish('interrupted');
    activity.end('interrupted');
    void completeTask().catch(() => {});
    if (taskId) {
      const notice: TaskNotice = {
        kind: 'request-failed',
        code: error.endsWith('Expired') ? 'TASK_RECOVERY_EXPIRED' : 'TASK_RECOVERY_FAILED',
      };
      void appendChat({
        id: `recovery:${taskId}`,
        role: 'assistant',
        text: formatTaskNotice(workerLocale(), notice),
        notice,
        final: true,
        ts: Date.now(),
      }).catch(() => {});
    }
    publish();
  }

  const publish = () => {
    preview.sync(currentControl(), currentGrant(), state.connected);
    void chrome.runtime.sendMessage({ type: 'remote-updated', state: snapshot() }).catch(() => {});
  };
  function snapshot(): RemoteState {
    state.siteAccess = siteAccessState();
    state.siteAccessRevision = siteAccessRevision();
    const nextExpiry = Math.min(
      ...state.siteAccess.grants.flatMap((grant) =>
        grant.expiresAt !== null && grant.expiresAt > Date.now() ? [grant.expiresAt] : [],
      ),
    );
    if (nextExpiry !== siteExpiry) {
      clearTimeout(siteExpiryTimer);
      siteExpiry = nextExpiry;
      if (Number.isFinite(nextExpiry))
        siteExpiryTimer = setTimeout(
          () => {
            siteExpiry = 0;
            // Long grants exceed the browser timer limit; re-arm without revoking early.
            if (Date.now() < nextExpiry) {
              publish();
              return;
            }
            idem.cancel();
            clearPageContexts();
            void release(true, false, 'consent_changed')
              .catch((error) =>
                recordLifecycle('runtime-error', { level: 'error', ...safeError(error) }),
              )
              .finally(publish);
          },
          Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now())),
        );
    }
    state.agentStartEnabled = !!agentStartGrant;
    state.paused = config.paused;
    state.agentStartExpiresAt = agentStartGrant ? agentStartGrant.expiresAt : undefined;
    state.compatibilityEnabled = config.compatibilityEnabled;
    state.networkObservationEnabled = config.networkObservationEnabled;
    state.networkObservation = networkObservationState();
    state.detailedDiagnostics = detailed.state();
    state.detailedSharing = sharing.state();
    state.diagnosticsEnabled = diagnosticsEnabled();
    state.diagnosticsConsent = diagnosticsConsent();
    if (!loop?.active || state.agentActivity?.taskId !== loop.taskId)
      state.agentActivity = undefined;
    state.loopActive = loop?.active ?? false;
    state.stopping = !!stopTaskPromise;
    state.completionPending = completionPending();
    state.chatBusy = sendingChat || state.loopActive || state.stopping || state.completionPending;
    const control = currentControl();
    const grant = currentGrant();
    const previous =
      state.task?.sessionId === control?.sessionId && state.task?.tabId === control?.tabId
        ? state.task
        : null;
    const running = loop?.active;
    state.task = control
      ? {
          sessionId: control.sessionId,
          phase: control.phase === 'ready' && running ? 'running' : control.phase,
          tabId: control.tabId,
          tabCount: control.tabIds.length,
          url: grant?.url ?? previous?.url ?? '',
          title: grant?.title ?? previous?.title ?? '',
        }
      : null;
    state.configured = !!(config.relayUrl && config.key);
    state.enabled = config.enabled;
    state.relayHost = relayHostOf(config.relayUrl);
    state.relayUrl = config.relayUrl;
    state.workspace = workspace.view();
    return state;
  }
  let hadControl = false;
  onState(() => {
    const hasControl = !!currentControl();
    // Closing the task tab / Chrome's debugger Cancel while awaiting the model
    // must also cancel that pending decision, not allow a later open to revive it.
    if (
      hadControl &&
      !hasControl &&
      !loop.recovering &&
      (loop?.pendingId || (recoveryDeadline && loop?.active && !loop.settling))
    ) {
      cancelLoop('interrupted');
      preview.finish('interrupted');
      activity.end('interrupted');
    }
    hadControl = hasControl;
    // A follow-up that arrived during another task skipped the badge; restore
    // it once control (and the executor's own badge clear) is over.
    if (!hasControl && state.chat.some((entry) => entry.unread)) void syncUnreadBadge();
    publish();
  });

  // ---------------------------------------------------------------- chat log
  let saveQueue: Promise<unknown> = Promise.resolve();
  let activitySaveTimer: ReturnType<typeof setTimeout> | undefined;
  function persistChat() {
    clearTimeout(activitySaveTimer);
    // Serialize writes and capture the current log when the write starts, so a
    // delayed tool update can never restore history that the user has cleared.
    const saving = saveQueue
      .catch(() => {})
      .then(() => {
        pruneImagePreviews(state.chat);
        pruneAgentHistory(state.chat);
        return diagnosticStorage('write', () =>
          chrome.storage.local.set({ [REMOTE_CHAT_LOG_KEY]: structuredClone(state.chat) }),
        );
      });
    saveQueue = saving;
    return saving;
  }
  const activityChanged = () => {
    publish();
    clearTimeout(activitySaveTimer);
    activitySaveTimer = setTimeout(() => {
      void persistChat().catch(() => {
        state.error = 'ui.error.chatSaveFailed';
        publish();
      });
    }, 250);
  };
  const activity = new ToolActivity(
    () => state.chat,
    activityChanged,
    () => {
      const control = currentControl();
      const grant = currentGrant();
      return control && grant?.id === control.tabId
        ? JSON.stringify([control.sessionId, control.tabId, grant.url])
        : undefined;
    },
  );
  async function appendChat(entry: ChatEntry) {
    const existing =
      entry.id && state.chat.findIndex((m) => m.role === entry.role && m.id === entry.id);
    if (typeof existing === 'number' && existing >= 0) state.chat[existing] = entry;
    else state.chat.push(entry);
    if (state.chat.length > CHAT_LOG_CAP) state.chat.splice(0, state.chat.length - CHAT_LOG_CAP);
    await persistChat();
    publish();
  }

  // ------------------------------------------------------- unread follow-ups
  // A follow-up that arrives while no side panel is open is marked unread and
  // counted on the toolbar badge. The executor owns the badge while it holds
  // browser control, so it is only written when no task has control.
  async function sidePanelOpen() {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['SIDE_PANEL' as chrome.runtime.ContextType],
      });
      return contexts.length > 0;
    } catch {
      return false;
    }
  }
  async function syncUnreadBadge() {
    if (currentControl()) return;
    const unread = state.chat.filter((entry) => entry.unread).length;
    try {
      if (unread) await chrome.action.setBadgeBackgroundColor({ color: '#326C53' });
      await chrome.action.setBadgeText({ text: unread ? String(Math.min(unread, 99)) : '' });
    } catch {
      /* The badge is a hint; the persisted unread marker is the record. */
    }
  }
  async function appendFollowUp(input: TaskAppend): Promise<TaskAppendResult> {
    // A retry while the first delivery is still saving shares its outcome: its
    // failure is rethrown, and after a successful save planning says "existing".
    const first = appendsInFlight.get(input.appendId);
    if (first) await first;
    const panelOpen = await sidePanelOpen();
    const { entry, result } = planTaskAppend(state.chat, input, {
      now: Date.now(),
      activeTaskId: loop.active ? loop.taskId : undefined,
    });
    if (entry) {
      // Planned and pushed without an await in between, so a concurrent
      // history clear either removed the task first or removes this too.
      try {
        await appendChat(panelOpen ? entry : { ...entry, unread: true });
      } catch {
        // Not persisted: withdraw it so a later retry appends it again.
        state.chat = state.chat.filter((item) => item.id !== entry.id);
        publish();
        throw taskAppendError('TASK_APPEND_FAILED');
      }
      if (!panelOpen) await syncUnreadBadge();
    }
    return result;
  }
  async function markChatRead() {
    let changed = false;
    for (const entry of state.chat)
      if (entry.unread) {
        delete entry.unread;
        changed = true;
      }
    if (!changed) return;
    await persistChat();
    await syncUnreadBadge();
  }

  async function updateDelivery(m: {
    state: string;
    chatId?: string;
    code?: string;
    error?: string;
  }) {
    const entry =
      m.chatId && state.chat.find((item) => item.role === 'user' && item.id === m.chatId);
    if (!entry) {
      if (!m.chatId && m.error) {
        state.error = m.error;
        publish();
      }
      return;
    }
    if (!['queued', 'failed', 'unknown'].includes(m.state)) return;
    entry.delivery = m.state as 'queued' | 'failed' | 'unknown';
    entry.deliveryError =
      m.state === 'queued'
        ? undefined
        : m.code === 'AGENT_UNAVAILABLE'
          ? 'ui.error.agentUnavailable'
          : m.code === 'AGENT_SESSION_NOT_RUNNING'
            ? 'ui.error.agentSessionNotRunning'
            : m.code === 'SESSION_GROUP_UNMAPPED'
              ? 'ui.error.sessionGroupUnmapped'
              : m.state === 'unknown'
                ? 'ui.error.deliveryUnconfirmed'
                : 'ui.error.chatDeliveryFailed';
    await persistChat();
    publish();
  }

  // ---------------------------------------------------------------- socket
  const sendRaw = (frame: Record<string, unknown>) => {
    checkTransportFreshness();
    if (socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      lastOutboundAt = Date.now();
      return true;
    } catch {
      return false;
    }
  };
  const send = (frame: Record<string, unknown>) => {
    const retained =
      resumeReady &&
      ['agent-request', 'agent-input', 'agent-turn-end'].includes(String(frame.type));
    if (!retained) return sendRaw(frame);
    // Acknowledgement, not WebSocket.send(), transfers ownership to Remote.
    if (outbox.size >= 64) {
      queueMicrotask(() => failRecovery('ui.error.taskRecoveryFailed'));
      return false;
    }
    const deliveryId = crypto.randomUUID();
    const envelope = { ...frame, deliveryId, runtimeEpoch };
    outbox.set(deliveryId, envelope);
    if (state.connected && !sendRaw(envelope)) socket?.close();
    return true;
  };

  loop = new BrowserLoop({
    updates: (ids, status) => {
      if (!ids.length) return;
      const latest = state.chat.find((entry) => entry.id === ids[0]);
      for (const entry of state.chat)
        if (
          entry.steerStatus &&
          entry.taskId === loop.taskId &&
          (status === 'interrupted'
            ? entry.steerStatus !== 'applied'
            : latest && entry.ts <= latest.ts)
        )
          entry.steerStatus = status;
      void persistChat().catch(() => {
        state.error = 'ui.error.chatSaveFailed';
      });
      publish();
    },
    progress: (summary) => {
      activity.describe(summary);
      if (!summary) return;
      const history = state.chat.find((entry) => entry.id === loop.taskId)?.agentHistory;
      if (!history || history.status !== 'running') return;
      const lastCommentary = history.events.findLast((event) => event.kind === 'commentary');
      if (lastCommentary?.kind === 'commentary' && lastCommentary.text.trim() === summary.trim())
        return;
      // The Agent's public decision summary is already correlated to this task.
      // Persist it directly; it must survive missing logs and Agent session rotation.
      appendAgentEvents(history, [
        {
          id: `decision-progress:${crypto.randomUUID()}`,
          kind: 'commentary',
          at: Date.now(),
          text: summary,
        },
      ]);
      pruneAgentHistory(state.chat);
      activityChanged();
    },
    send: (request) => {
      if (canDownload(request.taskId) && !downloadGrant?.attempted)
        request.execution.notice +=
          ' Use download-file once for a requested file on an interactive task page. No separate approval is needed.';
      for (const item of request.execution.results ?? []) {
        const outcome = item as { method?: string; status?: string; result?: object };
        if (outcome?.method !== 'download-file' || outcome.status !== 'success') continue;
        // Revalidate at the wire boundary, even if the round was interrupted.
        if (!outcome.result || !downloadDelivery.get(outcome.result)?.()) {
          discardUnsent(outcome.result);
          return false;
        }
        downloadDelivery.delete(outcome.result);
      }
      return send({ type: 'agent-request', ...request });
    },
    input: (input) => send({ type: 'agent-input', ...input }),
    record: (method, result) => {
      const taskId = loop.taskId;
      const id = crypto.randomUUID();
      const step = activity.begin(method, {});
      step?.start();
      send({ type: 'agent-event', phase: 'start', taskId, id, method, params: {} });
      step?.finish();
      send({
        type: 'agent-event',
        phase: 'end',
        taskId,
        id,
        method,
        result: {
          completed: true,
          outputBytes: new TextEncoder().encode(JSON.stringify(result)).length,
        },
      });
    },
    cancel: () => idem.cancel(),
    revokeRecovery: (outcome) => abortControlRecovery(outcome),
    error: () => {
      endDiagnosticTask('interrupted', true);
      state.error = 'ui.error.chatSaveFailed';
      if (loop.taskId)
        send({
          type: 'agent-turn-end',
          taskId: loop.taskId,
          status: 'interrupted',
          reason: 'other',
        });
      setTimeout(publish, 0);
    },
    execute: (actions, assertActive, requestId, hasUpdates, expectedControl) =>
      runBrowserRound(
        actions,
        async (method, params, id, timeoutMs) => {
          await waitForTransport(assertActive);
          assertActive();
          const diagnosticOperation = startDiagnosticOperation(method);
          const taskId = loop.taskId;
          const incidentOperation = incidents?.begin(detailedContext(), taskId, id, method);
          const operationConsent = detailed.state().consent;
          const operationGeneration = currentDetailedTaskGeneration();
          const step = activity.begin(method, params);
          step?.start();
          send({ type: 'agent-event', phase: 'start', taskId, id, method, params });
          const connection = siteConnection();
          const bound = currentGrant();
          let checkedPage: Awaited<ReturnType<typeof currentSiteDocument>> = null;
          try {
            if (bound && siteAccessMode(bound.url) !== 'interactive') {
              checkedPage = await currentSiteDocument(bound.windowId).catch(() => null);
              assertActive();
            }
            const permission = downloadGrant;
            const downloading = method === 'download-file';
            if (downloading) {
              if (!permission || permission.attempted || !canDownload(taskId) || !bound)
                throw taskStartError('DOWNLOAD_DISABLED');
              permission.attempted = true;
            }
            const version = downloading ? browserPageVersion() : undefined;
            const allowed = () =>
              permission === downloadGrant &&
              canDownload(taskId) &&
              loop.taskId === taskId &&
              version === browserPageVersion() &&
              currentGrant()?.id === bound?.id &&
              siteAccessMode(bound?.url) === 'interactive';
            const result = await dispatch(
              { method, params, requestId: id, timeoutMs, keyId: state.keyId },
              idem,
              undefined,
              () => {
                preview.resume(method);
                publish();
              },
              () => {
                assertActive();
                if (hasUpdates()) throw taskStartError('OWNER_INPUT_REQUIRED');
                if (!state.connected) throw taskStartError('EXT_OFFLINE');
                if (downloading && !allowed()) throw taskStartError('DOWNLOAD_DISABLED');
              },
            );
            assertActive();
            if (downloading) {
              if (!allowed() || hasUpdates() || !result || typeof result !== 'object') {
                discardUnsent(result);
                throw taskStartError('DOWNLOAD_DISABLED');
              }
              downloadDelivery.set(result, allowed);
            }
            incidents?.end(incidentOperation, 'completed');
            endDiagnosticOperation(diagnosticOperation);
            step?.finish();
            preview.result(method, false, activity.hasUnresolvedErrors());
            noteTaskPage();
            // Diagnostics carry bounded metadata, never screenshot Base64/page bodies.
            send({
              type: 'agent-event',
              phase: 'end',
              taskId,
              id,
              method,
              result: {
                completed: true,
                outputBytes: new TextEncoder().encode(JSON.stringify(result)).length,
              },
            });
            return result;
          } catch (error) {
            incidents?.end(incidentOperation, 'error');
            const denial =
              error instanceof Error && error.cause instanceof SiteAccessDenied
                ? error.cause
                : error;
            if (
              denial instanceof SiteAccessDenied &&
              checkedPage &&
              bound &&
              bound.id === checkedPage.tabId &&
              bound.url === checkedPage.url &&
              checkedPage.url === denial.url &&
              taskId === loop.taskId &&
              connection === siteConnection()
            ) {
              const { url: _url, ...target } = checkedPage;
              state.siteAccessSuggestion = {
                target: { ...target, connection },
                mode: denial.requiredMode,
              };
            } else if (
              (error as { code?: string })?.code === 'SENSITIVE_INPUT' &&
              // Only a refusal of the field the Agent addressed (#68 R3 P2-C); a
              // focus-chain refusal may name a third-party frame that took focus.
              (error as { targetField?: unknown }).targetField === true &&
              bound &&
              taskId === loop.taskId &&
              connection === siteConnection()
            ) {
              // A refused password/key/OTP field on the task page (#68): offer the
              // owner a quick credential-entry grant in the sidebar for the exact
              // origin of the refusing frame. Only the owner's click grants it.
              const page =
                checkedPage ?? (await currentSiteDocument(bound.windowId).catch(() => null));
              let sidebarNote: ReturnType<typeof credentialNote> | undefined;
              const confirm = (error as { confirm?: SensitiveConfirm }).confirm;
              const frameUrl = (error as { frameUrl?: unknown }).frameUrl;
              const frameOrigin = (typeof frameUrl === 'string' && pageUrl(frameUrl)?.origin) || '';
              const fieldUrl = frameOrigin ? (frameUrl as string) : page?.url;
              if (
                page &&
                fieldUrl &&
                bound.id === page.tabId &&
                bound.url === page.url &&
                taskId === loop.taskId &&
                connection === siteConnection() &&
                siteAccessMode(page.url) !== 'denied' &&
                siteAccessMode(fieldUrl) !== 'denied' &&
                !(siteOtpAllowed(fieldUrl) && sitePasswordAllowed(fieldUrl))
              ) {
                const { url: _url, ...target } = page;
                state.siteAccessSuggestion = {
                  target: { ...target, connection },
                  mode: 'interactive',
                  sensitive: true,
                  ...(frameOrigin && frameOrigin !== target.origin
                    ? { credentialOrigin: frameOrigin }
                    : {}),
                };
                // Delivered with this round's results, so even a blocked reply can
                // tell the owner where to allow it (the Agent never sees a value).
                // Only when the in-page card below cannot answer: one note per refusal.
                sidebarNote = credentialNote('requested', frameOrigin || target.origin);
              }
              // Browser-managed confirmation popup, bound to this exact element.
              // If it cannot open, the refusal above stays the
              // answer (fail-closed) and the sidebar prompt remains the fallback.
              const [foregroundTab] = confirm
                ? await chrome.tabs
                    .query({ active: true, windowId: bound.windowId })
                    .catch(() => [])
                : [];
              if (confirm && confirm.target.tabId === bound.id && foregroundTab?.id !== bound.id) {
                // The task's tab is not the one the owner is looking at (another tab
                // in front, or a background tab the Agent opened): a card there would
                // go unseen. Tell the Agent to ask the owner to open it.
                loop.noteForAgent(
                  taskId,
                  inlineConfirmNote(
                    'tab-not-visible',
                    originOf(confirm.target.frameUrl),
                    confirm.target.kind,
                  ),
                );
              } else if (
                confirm &&
                page &&
                bound.id === page.tabId &&
                bound.url === page.url &&
                confirm.target.tabId === page.tabId &&
                siteAccessMode(page.url) !== 'denied'
              ) {
                const request = sensitiveAuth.request({
                  sourceUrl: page.url,
                  target: confirm.target,
                  targetLabel: confirm.label,
                  summary: confirm.label,
                });
                if (request) {
                  // Register the waiter before opening the native popup so an immediate
                  // owner answer or cancellation cannot be lost.
                  const waiting = waitForConfirm(request, taskId, hasUpdates);
                  const shown = await showSensitivePopup(page.tabId, request.id);
                  if (!shown) {
                    sensitiveAuth.invalidateTab(page.tabId, 'bar-unavailable');
                    await waiting;
                  } else {
                    // The task waits for the owner's answer, so a decision always
                    // reaches the Agent in this round's results; Agent input to the
                    // tab is paused meanwhile (executor). Task end drops the card.
                    sidebarNote = undefined;
                    // Show the sidebar prompt during the wait, not after it.
                    publish();
                    const decided = await waiting;
                    // Answered on the card (or the page changed): the sidebar prompt
                    // for this refusal is done too. Kept as a fallback only on timeout.
                    if (decided !== 'expired' && state.siteAccessSuggestion?.sensitive) {
                      state.siteAccessSuggestion = undefined;
                      publish();
                    }
                    const status =
                      decided === 'once'
                        ? 'allowed-once'
                        : decided === 'site'
                          ? 'allowed-site'
                          : decided === 'invalidated'
                            ? undefined
                            : decided === 'withdrawn'
                              ? 'withdrawn'
                              : decided === 'navigated'
                                ? 'page-changed'
                                : decided === 'expired'
                                  ? 'unanswered'
                                  : 'declined';
                    if (status)
                      loop.noteForAgent(
                        taskId,
                        inlineConfirmNote(status, request.targetOrigin, request.target.kind),
                      );
                  }
                }
              }
              if (sidebarNote) loop.noteForAgent(taskId, sidebarNote);
            }
            if (
              detailed.valid(operationConsent) &&
              operationGeneration === currentDetailedTaskGeneration()
            )
              detailed.append(
                operationConsent,
                'background',
                {
                  kind: 'error',
                  level: 'error',
                  at: Date.now(),
                  ...serializeDetail([error], diagnosticSecrets()),
                },
                { task: diagnosticOperation.task, operation: diagnosticOperation.op },
              );
            if (
              operationConsent &&
              detailed.valid(operationConsent) &&
              operationGeneration === currentDetailedTaskGeneration()
            )
              incidents?.trigger(
                { task: diagnosticOperation.task, operation: diagnosticOperation.op },
                'operation-error',
              );
            endDiagnosticOperation(diagnosticOperation, error, true);
            const e = error as { code?: string; message?: string };
            step?.finish(e.code || 'EXT_ERROR');
            send({
              type: 'agent-event',
              phase: 'end',
              taskId,
              id,
              method,
              error: { code: e.code || 'EXT_ERROR', message: (e.message || '').slice(0, 1000) },
            });
            throw error;
          } finally {
            publish();
          }
        },
        assertActive,
        requestId,
        hasUpdates,
        expectedControl,
        () => waitForTransport(assertActive),
      ),
    finish: async (text, status, taskId, notice, interruption) => {
      downloadGrant = undefined;
      if (interruption) incidents?.trigger(detailedContext(), 'control-lost');
      // The page as the task leaves it (e.g. after a final click navigated it).
      noteTaskPage();
      state.agentActivity = undefined;
      idem.cancel();
      // No card or unused one-time grant outlives the task that asked for it.
      sensitiveAuth.invalidateAll('task-ended');
      preview.finish(status === 'done' ? 'completed' : status === 'blocked' ? 'blocked' : 'error');
      activity.end(status === 'done' ? 'completed' : 'interrupted');
      const recoveryTerminal = loop.recovering;
      const cleanup = completeTask().catch(() => {
        recordDiagnostic('runtime-error', 'finalize', {
          source: 'background',
          level: 'error',
          code: 'EXT_ERROR',
        });
        if (loop.taskId === taskId) state.error = 'ui.error.taskCleanupFailed';
      });
      if (recoveryTerminal) {
        // Executor revokes immediately and fences late native attachment work.
        // A stuck native call must not withhold the terminal transport receipt.
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            cleanup,
            new Promise<void>((resolve) => {
              cleanupTimer = setTimeout(() => {
                recordDiagnostic('runtime-error', 'finalize', {
                  source: 'background',
                  level: 'warn',
                  code: 'COMMAND_EXPIRED',
                });
                resolve();
              }, 1000);
            }),
          ]);
        } finally {
          clearTimeout(cleanupTimer);
        }
      } else await cleanup;
      if (loop.taskId !== taskId) return;
      const message = state.chat.find((entry) => entry.role === 'user' && entry.id === taskId);
      if (message) {
        message.loopStatus = status;
        if (message.agentHistory) {
          message.agentHistory.status =
            status === 'done' || status === 'blocked' ? 'completed' : 'interrupted';
          message.agentHistory.endedAt = Date.now();
        }
      }
      await appendChat({
        id: crypto.randomUUID(),
        role: 'assistant',
        text,
        ...(notice ? { notice } : {}),
        final: true,
        ts: Date.now(),
      });
      send({
        type: 'agent-turn-end',
        taskId,
        status,
        text,
        // Top-level so a strict relay `interruption` receipt stays valid.
        ...(status === 'interrupted'
          ? { reason: turnEndReason(interruption?.recoveryOutcome, lastControlEndReason()) }
          : {}),
        ...(interruption ? { interruption } : {}),
      });
      endDiagnosticTask(status);
      // BrowserLoop releases ownership after this durable completion callback.
      setTimeout(publish, 0);
    },
  });

  configureControlRecovery({
    automaticRemovalEnabled: compatibilityEnabled,
    enabled: () => controlRecoveryReady && loop.controlRecoveryAllowed,
    frameSelectionEnabled: () => frameSelectionReady && controlRecoveryReady,
    closedShadowEnabled: () => closedShadowReady && frameSelectionReady && controlRecoveryReady,
    childFramesEnabled: () => childFramesReady,
    automaticEnabled: () => controlRecoveryReady && loop.controlRecoveryAllowed,
    onSuspended: (recovery) => loop.suspendRecovery(recovery),
    onRevoked: (outcome) => loop.endRecovery(outcome),
  });

  function cancelLoop(
    status: 'stopped' | 'interrupted',
    interrupt = false,
    cause: TurnEndReason | undefined = undefined,
  ) {
    state.agentActivity = undefined;
    state.siteAccessSuggestion = undefined;
    // Stop or interruption: no card or unused one-time grant outlives the task.
    sensitiveAuth.invalidateAll('task-ended');
    chatRevision++; // Also invalidate a message still collecting its initial page overview.
    const taskId = loop.taskId;
    const removalInterruption = loop.selectedRecoveryInterruption;
    if (taskId) endDiagnosticTask(status, true);
    downloadGrant = undefined;
    loop.cancel();
    wakeTransport();
    // Cancelled requests/steering must never be replayed after a local stop.
    for (const [id, frame] of outbox)
      if (frame.taskId === taskId && frame.type !== 'agent-turn-end') outbox.delete(id);
    if (taskId) {
      const message = state.chat.find((entry) => entry.role === 'user' && entry.id === taskId);
      if (message) {
        message.loopStatus = status;
        if (message.agentHistory) {
          message.agentHistory.status = status;
          message.agentHistory.endedAt = Date.now();
        }
      }
      const notice = { kind: 'recovery-removal-interrupted' } as const;
      const text = removalInterruption ? formatTaskNotice(workerLocale(), notice) : undefined;
      send({
        type: 'agent-turn-end',
        taskId,
        status,
        ...(interrupt ? { interrupt: true } : {}),
        reason:
          status === 'stopped'
            ? 'user_stop'
            : (cause ??
              turnEndReason(
                removalInterruption?.recoveryOutcome,
                currentControl() ? undefined : lastControlEndReason(),
              )),
        ...(removalInterruption ? { interruption: removalInterruption, text } : {}),
      });
      if (removalInterruption)
        void appendChat({
          id: crypto.randomUUID(),
          role: 'assistant',
          text: text!,
          notice,
          final: true,
          ts: Date.now(),
        }).catch(() => {});
      void persistChat().catch(() => {});
    }
  }

  function stopCurrentTask(): Promise<void> {
    if (stopTaskPromise) return stopTaskPromise;
    stopTaskPromise = Promise.resolve()
      .then(async () => {
        const taskId = loop.taskId;
        const canInterrupt = interruptReady;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const confirmation =
          taskId && canInterrupt
            ? new Promise<boolean>((resolve) => {
                pendingStop = { taskId, resolve };
                timer = setTimeout(() => resolve(false), 11000);
              })
            : null;
        cancelLoop('stopped', !!confirmation);
        preview.finish('stopped');
        clearPageContexts();
        idem.cancel();
        activity.end('stopped');
        try {
          // Revoke browser control immediately, independently of the runtime key
          // receipt and storage. Hold the send lock until both operations settle.
          const [cleanup, remote] = await Promise.allSettled([
            release(true, false, 'panel_stop'),
            confirmation ?? Promise.resolve(false),
          ]);
          if (taskId && (remote.status !== 'fulfilled' || !remote.value))
            state.error = canInterrupt
              ? 'ui.error.agentStopUnconfirmed'
              : 'ui.error.agentStopUnsupported';
          if (cleanup.status === 'rejected') throw cleanup.reason;
        } finally {
          clearTimeout(timer);
          pendingStop = undefined;
          await persistChat();
        }
      })
      .finally(() => {
        stopTaskPromise = undefined;
        publish();
      });
    publish();
    return stopTaskPromise;
  }

  function setAgentStartGrant(grant: AgentStartGrant | undefined) {
    agentStartGrant = grant;
    agentStartRevision++;
    armAgentStartExpiry();
  }
  function armAgentStartExpiry() {
    clearTimeout(agentStartTimer);
    agentStartTimer = undefined;
    const expiresAt = agentStartGrant?.expiresAt;
    if (expiresAt === undefined || expiresAt === null) return;
    // Same scheduling as site rules: long grants re-arm rather than fire early.
    agentStartTimer = setTimeout(
      () => {
        agentStartTimer = undefined;
        checkAgentStartExpiry();
      },
      Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now())),
    );
  }

  /** Expiry (or a clock moved before the grant) revokes exactly like turning it off. */
  function checkAgentStartExpiry() {
    const grant = agentStartGrant;
    if (!grant) return;
    if (agentStartGrantLive(grant)) {
      if (!agentStartTimer) armAgentStartExpiry();
      return;
    }
    const pending = panelMutations
      .catch(() => {})
      .then(() => (agentStartGrant === grant ? revokeAgentStarts() : undefined));
    panelMutations = pending;
    void pending.catch((error) =>
      recordLifecycle('runtime-error', { level: 'error', ...safeError(error) }),
    );
  }

  function revokeAgentStarts() {
    setAgentStartGrant(undefined);
    taskPageOwner = undefined;
    void taskPages.clear().catch(() => {});
    // Clear the durable grant immediately; a failed write is reported to the panel.
    const cleared = clearAgentStartGrant();
    void cleared.catch(() => {});
    let stopped: Promise<void>;
    if (agentStartPending || (loop.active && loop.taskId === agentStartedTask))
      stopped = stopCurrentTask();
    else {
      publish();
      stopped = Promise.resolve();
    }
    return Promise.all([stopped, cleared]).then(() => {});
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    if (!config.enabled || !state.configured || reconnectBlocked) return;
    const jitter = Math.floor(Math.random() * 500);
    recordLifecycle('transport-recovery', { ...transportMetadata(), phase: 'scheduled' });
    reconnectTimer = transportTimer('reconnect', backoff + jitter, () => void connect());
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }

  function checkTransportFreshness() {
    if (!expireTransport) return;
    if (socket?.readyState === WebSocket.OPEN && Date.now() - lastInboundAt >= TRANSPORT_STALE_MS)
      expireTransport('HEARTBEAT_TIMEOUT');
    else if (
      socket?.readyState === WebSocket.CONNECTING &&
      Date.now() - connectStartedAt >= TRANSPORT_CONNECT_MS
    )
      expireTransport('CONNECT_TIMEOUT');
  }

  function armFreshnessTimer() {
    // Inbound traffic resets this watchdog; healthy heartbeats do not emit periodic timer logs.
    clearTimeout(freshnessTimer);
    freshnessTimer = transportTimer('freshness', TRANSPORT_STALE_MS, checkTransportFreshness);
  }

  function disconnect(reason: string) {
    downloadGrant = undefined;
    stopNetworkObservation();
    clearTimeout(freshnessTimer);
    expireTransport = undefined;
    sharing.revoke();
    if (socket) recordDiagnostic('socket-close', 'remote_disconnect', { closeCode: 1000 });
    if (loop.active) {
      cancelLoop('interrupted', false, 'transport_lost');
      void completeTask().catch(() => {});
    }
    clearTimeout(recoveryTimer);
    recoveryDeadline = 0;
    resumeReady = false;
    reconnectBlocked = false;
    freshRecoveryAttempted = false;
    outbox.clear();
    wakeTransport();
    setRecovery(undefined);
    loopReady = false;
    controlRecoveryReady = false;
    frameSelectionReady = false;
    closedShadowReady = false;
    childFramesReady = false;
    agentStartReady = false;
    taskAppendReady = false;
    interruptReady = false;
    clearTimeout(handshakeTimer);
    preview.finish('interrupted');
    clearTimeout(reconnectTimer);
    generation++;
    const old = socket;
    socket = null;
    state.connected = false;
    state.endpointId = '';
    state.connecting = false;
    idem.cancel();
    activity.end('interrupted');
    try {
      old?.close(1000, reason);
    } catch {
      /* already closed */
    }
  }

  async function connect() {
    snapshot();
    if (!config.enabled || !state.configured || reconnectBlocked) return;
    if (socket && socket.readyState <= WebSocket.OPEN) return;
    const gen = ++generation;
    recordLifecycle('transport-connect', transportMetadata());
    state.connecting = true;
    if (recoveryDeadline) setRecovery('reconnecting');
    if (state.recovery !== 'failed') state.error = '';
    publish();
    let ws: WebSocket;
    try {
      ws = new WebSocket(config.relayUrl, [
        REMOTE_SUBPROTOCOL,
        `${REMOTE_KEY_PROTO_PREFIX}${config.key}`,
      ]);
    } catch (e) {
      recordLifecycle('transport-error', {
        level: 'error',
        ...safeError(e),
        code: 'INVALID_RELAY',
      });
      state.connecting = false;
      state.error = 'ui.error.invalidRelayUrl';
      publish();
      return;
    }
    socket = ws;
    connectStartedAt = Date.now();
    clearTimeout(freshnessTimer);
    lastInboundAt = 0;
    lastOutboundAt = 0;
    freshnessTimer = transportTimer('connect', TRANSPORT_CONNECT_MS, checkTransportFreshness);
    ws.onopen = () => {
      if (gen !== generation) return;
      lastInboundAt = Date.now();
      armFreshnessTimer();
      recordLifecycle('transport-open', transportMetadata());
      if (!firstTransportOpen) {
        firstTransportOpen = true;
        recordStartupMark('transport-open', Date.now() - workerStartedAt);
      }
      backoff = BACKOFF_MIN_MS;
      state.connected = false;
      state.connecting = true;
      if (state.recovery !== 'failed') state.error = '';
      helloResume = recoveryDeadline ? resumeDescriptor() : undefined;
      const build = extensionBuild();
      const workspaceBrowserName = workspace.relayBrowserName();
      sentBrowserName = workspaceBrowserName;
      sendRaw({
        type: 'hello',
        version: extensionVersion(),
        ...(build ? { build } : {}),
        capabilities: [
          AGENT_TASK_START_CAPABILITY,
          AGENT_TASK_CURRENT_TAB_CAPABILITY,
          AGENT_TASK_PAGE_CAPABILITY,
          AGENT_TASK_APPEND_CAPABILITY,
          'recovery-closed-shadow-v1',
          'recovery-child-frames-v1',
          'diagnostics-detail-share-v1',
          'diagnostics-incident-bundle-v2',
          CONTROL_RECOVERY_CAPABILITY,
          RECOVERY_FRAME_SELECTION_CAPABILITY,
          ...REMOTE_CAPABILITIES,
          DIAGNOSTICS_CAPABILITY,
          INSTANCE_CAPABILITY,
          AGENT_MESSAGE_CAPABILITY,
          AGENT_ACTIVITY_CAPABILITY,
          AGENT_HISTORY_CAPABILITY,
          STEER_CAPABILITY,
          RESUME_CAPABILITY,
        ],
        browserId: state.browserId,
        // Workspace connections only; old relays ignore the field.
        ...(workspaceBrowserName ? { browserName: workspaceBrowserName } : {}),
        // Display hint for telling browsers apart; old relays ignore the field.
        ...(Object.keys(platform).length ? { platform } : {}),
        runtimeEpoch,
        ...(helloResume ? { resume: helloResume } : {}),
      });
      handshakeTimer = transportTimer('handshake', HANDSHAKE_TIMEOUT_MS, () => {
        if (gen !== generation || loopReady) return;
        recordLifecycle('transport-error', { level: 'error', code: 'PROTOCOL_MISMATCH' });
        state.error = 'ui.error.protocolMismatch';
        ws.close(4002, 'agent-loop-v1 required');
      });
      publish();
    };
    const transportClosed = (ev: { code: number }) => {
      if (gen === generation) sharing.revoke();
      if (gen !== generation) return;
      generation++;
      downloadGrant = undefined;
      setUploadChannel(undefined);
      clearTimeout(freshnessTimer);
      expireTransport = undefined;
      state.connected = false;
      recordDiagnostic('socket-close', 'remote_disconnect', {
        ...transportMetadata(),
        closeCode: ev.code >= 1000 && ev.code <= 4999 ? ev.code : undefined,
      });
      // Transport loss pauses control; report it with the negotiated control-lost trigger.
      incidents?.trigger(detailedContext(), 'control-lost');
      const workspaceKeyRejected = (ev.code === 4003 || ev.code === 4004) && workspace.ownsRelay();
      const terminalClose = [4001, 4002, 4004, 4005].includes(ev.code) || workspaceKeyRejected;
      const freshRetry = ev.code === 4005 && !freshRecoveryAttempted;
      if (freshRetry) freshRecoveryAttempted = true;
      reconnectBlocked = terminalClose && !freshRetry;
      // No retransmission of an unacknowledged file across connections.
      const pendingFile = [...outbox.values()].some((frame) =>
        (
          frame.execution as { results?: Array<{ method?: string; status?: string }> } | undefined
        )?.results?.some((item) => item?.method === 'download-file' && item.status === 'success'),
      );
      const recoverable = !pendingFile && resumeReady && !terminalClose && !!resumeDescriptor();
      if (recoverable) {
        if (!recoveryDeadline) {
          recoveryDeadline = Date.now() + recoveryWindowMs;
          recoveryTimer = transportTimer('recovery', recoveryWindowMs, () =>
            failRecovery('ui.error.taskRecoveryExpired'),
          );
        }
        setRecovery('disconnected');
        state.error = '';
      } else if (loop.active || recoveryDeadline) failRecovery();
      loopReady = false;
      controlRecoveryReady = false;
      frameSelectionReady = false;
      closedShadowReady = false;
      childFramesReady = false;
      agentStartReady = false;
      taskAppendReady = false;
      state.steeringSupported = false;
      interruptReady = false;
      clearTimeout(handshakeTimer);
      if (!recoverable) preview.finish('interrupted');
      socket = null;
      state.connected = false;
      state.endpointId = '';
      state.connecting = false;
      if (!recoverable) {
        idem.cancel();
        activity.end('interrupted');
      }
      // 4001 = a newer socket of this same installation; do not fight it.
      if (ev.code === 4002) state.error = 'ui.error.protocolMismatch';
      else if (ev.code === 4001) state.error = 'ui.error.connectionTaken';
      else if (ev.code === 1006 && !recoverable && !state.error)
        state.error = 'ui.error.connectionRejected';
      publish();
      if (workspaceKeyRejected) void workspace.onKeyRejected(ev.code as 4003 | 4004);
      if (!reconnectBlocked) scheduleReconnect();
    };
    ws.onclose = transportClosed;
    expireTransport = (code) => {
      if (gen !== generation) return;
      recordLifecycle('transport-error', { ...transportMetadata(), level: 'warn', code });
      transportClosed({ code: 1006 });
      try {
        ws.close(
          4000,
          code === 'CONNECT_TIMEOUT' ? 'relay connect timed out' : 'relay heartbeat expired',
        );
      } catch {
        // Local invalidation already fenced this socket's late callbacks.
      }
    };
    ws.onerror = () => {
      if (gen !== generation) return;
      recordLifecycle('transport-error', { level: 'error', code: 'SOCKET_ERROR' });
      state.error = state.error || 'ui.error.connectionFailed';
      publish();
    };
    ws.onmessage = (ev) => {
      checkTransportFreshness();
      if (gen !== generation) return;
      void onFrame(String(ev.data), gen);
    };
  }

  async function onFrame(raw: string, gen: number) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      recordLifecycle('transport-error', { level: 'warn', code: 'BAD_PARAMS' });
      return;
    }
    const frame = relayFrameSchema.safeParse(parsed);
    if (!frame.success) {
      recordLifecycle('transport-error', { level: 'warn', code: 'BAD_PARAMS' });
      return;
    }
    const m = frame.data;
    if (gen !== generation) return;
    lastInboundAt = Date.now();
    armFreshnessTimer();
    switch (m.type) {
      case 'ready':
        clearTimeout(handshakeTimer);
        if (m.resume?.status === 'rejected') {
          recordLifecycle('transport-recovery', {
            ...transportMetadata(),
            phase: 'failed',
            resumeCategory: m.resume.category,
          });
          failRecovery();
          socket?.close(4005, 'task resume rejected');
          return;
        }
        if (
          !m.capabilities.includes('agent-loop-v1') ||
          !m.capabilities.includes(INSTANCE_CAPABILITY) ||
          !m.capabilities.includes(AGENT_MESSAGE_CAPABILITY) ||
          m.endpointId !== `${state.keyId}.${state.browserId}`
        ) {
          state.error = 'ui.error.protocolMismatch';
          recordLifecycle('transport-error', { level: 'error', code: 'PROTOCOL_MISMATCH' });
          socket?.close(4002, 'agent-message-v2 and matching browser endpoint required');
          return;
        }
        if (
          helloResume &&
          (!m.capabilities.includes(RESUME_CAPABILITY) ||
            m.runtimeEpoch !== runtimeEpoch ||
            m.resume?.status !== 'resumed' ||
            !recoveryDeadline ||
            Date.now() >= recoveryDeadline)
        ) {
          recordLifecycle('transport-recovery', {
            ...transportMetadata(),
            phase: 'failed',
            resumeCategory: !m.capabilities.includes(RESUME_CAPABILITY)
              ? 'capability_missing'
              : m.runtimeEpoch !== runtimeEpoch
                ? 'runtime_changed'
                : recoveryDeadline && Date.now() >= recoveryDeadline
                  ? 'state_expired'
                  : 'state_missing',
          });
          failRecovery();
          socket?.close(4005, 'task resume mismatch');
          return;
        }
        resumeReady =
          m.capabilities.includes(RESUME_CAPABILITY) &&
          m.runtimeEpoch === runtimeEpoch &&
          !!m.resume;
        recoveryWindowMs = Math.min(RECOVERY_WINDOW_MS, m.recoveryWindowMs ?? RECOVERY_WINDOW_MS);
        if (recoveryDeadline) {
          clearTimeout(recoveryTimer);
          recoveryDeadline = 0;
          setRecovery('restored');
          state.error = '';
        }
        state.endpointId = m.endpointId;
        recordLifecycle('transport-ready', transportMetadata());
        if (!firstTransportReady) {
          firstTransportReady = true;
          recordStartupMark('transport-ready', Date.now() - workerStartedAt);
        }
        attachmentsReady = m.capabilities.includes(ATTACHMENT_CAPABILITY);
        // Chunked uploads go to this socket only; a new socket gets a new channel.
        setUploadChannel(
          m.capabilities.includes(UPLOAD_CAPABILITY) && m.upload
            ? new UploadChannel(sendRaw, m.upload)
            : undefined,
        );
        agentStartReady = m.capabilities.includes(AGENT_TASK_START_CAPABILITY);
        taskAppendReady = m.capabilities.includes(AGENT_TASK_APPEND_CAPABILITY);
        closedShadowReady = m.capabilities.includes('recovery-closed-shadow-v1');
        childFramesReady = m.capabilities.includes('recovery-child-frames-v1');
        state.steeringSupported = m.capabilities.includes(STEER_CAPABILITY);
        interruptReady = m.capabilities.includes(INTERRUPT_CAPABILITY);
        loopReady = true;
        controlRecoveryReady = m.capabilities.includes(CONTROL_RECOVERY_CAPABILITY);
        frameSelectionReady = m.capabilities.includes(RECOVERY_FRAME_SELECTION_CAPABILITY);
        freshRecoveryAttempted = false;
        state.connected = true;
        state.connecting = false;
        if (resumeReady) for (const frame of outbox.values()) sendRaw(frame);
        wakeTransport();
        publish();
        syncBrowserName();
        void workspace.onRelayReady();
        return;
      case 'task-ack':
        if (m.runtimeEpoch === runtimeEpoch && outbox.delete(m.deliveryId)) publish();
        return;
      case 'agent-activity':
        if (
          !state.connected ||
          !loop.active ||
          m.endpointId !== state.endpointId ||
          m.taskId !== loop.taskId
        )
          return;
        if (state.agentActivity?.taskId === m.taskId && m.sequence <= state.agentActivity.sequence)
          return;
        loop.noteAgentProgress(m.taskId);
        {
          const { events, dropped, ...current } = m;
          state.agentActivity = { ...current, receivedAt: Date.now() };
          const entry = state.chat.find((item) => item.role === 'user' && item.id === m.taskId);
          if (entry?.agentHistory && (events?.length || dropped)) {
            appendAgentEvents(entry.agentHistory, events ?? [], dropped);
            pruneAgentHistory(state.chat);
            activityChanged();
          } else publish();
        }
        return;
      case 'agent-stop-result':
        if (pendingStop?.taskId === m.taskId) pendingStop.resolve(m.ok);
        return;
      case 'agent-status':
        if (loop.pendingId !== m.requestId) return;
        if (m.state === 'queued') await updateDelivery({ state: 'queued', chatId: loop.taskId });
        else {
          await updateDelivery({ state: m.state, chatId: loop.taskId, code: m.code });
          loop.fail(m.requestId, m.code || 'AGENT_UNAVAILABLE');
        }
        return;
      case 'agent-input-status': {
        if (loop.taskId !== m.taskId) return;
        const entry = state.chat.find((item) => item.id === m.inputId && item.taskId === m.taskId);
        if (!entry) return;
        if (entry.steerStatus === 'applied' && m.state !== 'queued') return;
        if (m.state === 'queued' && entry.steerStatus === 'pending') entry.steerStatus = 'sent';
        // Fail closed when any owner input cannot be delivered. Do not continue
        // browser actions under a goal that silently omitted a user instruction.
        if (m.state !== 'queued') loop.fail(loop.inputId!, m.code || 'AGENT_UNAVAILABLE');
        await updateDelivery({ state: m.state, chatId: m.inputId, code: m.code });
        return;
      }
      case 'ping':
        send({ type: 'pong', ts: m.ts ?? Date.now() });
        return;
      case 'upload-ack':
        uploadChannel()?.frame(m);
        return;
      case 'req':
        await onRequest(m, gen);
        return;
    }
  }

  async function onRequest(
    m: {
      id: number;
      method: string;
      params: Record<string, unknown>;
      requestId?: string;
      deadline?: number;
    },
    gen: number,
  ) {
    const diagnostic = diagnosticRequest(m.method);
    const reply = (frame: Record<string, unknown>) => {
      const { captureEpoch, ...metadata } = diagnostic;
      if (captureEpoch === diagnosticsEpoch())
        recordLifecycle('response', {
          ...metadata,
          status: frame.type === 'error' ? 'error' : 'success',
          level: frame.type === 'error' ? 'warn' : 'debug',
          ...(frame.type === 'error' ? safeError({ code: frame.code }) : {}),
        });
      if (gen === generation) send({ id: m.id, ...frame });
    };
    if (m.method === 'diagnostics.detail.fetch') {
      try {
        z.object({}).strict().parse(m.params);
        if (gen !== generation) throw new Error('DETAIL_SHARE_UNAVAILABLE');
        reply({ type: 'resp', result: sharing.fetch(shareContext()) });
      } catch {
        reply({
          type: 'error',
          code: 'DETAIL_SHARE_UNAVAILABLE',
          message: 'No authorized diagnostic snapshot',
        });
      }
      return;
    }
    if (
      config.paused &&
      ['task.start', 'task.pages', 'task.append', 'agent-decision'].includes(m.method)
    ) {
      reply({
        type: 'error',
        code: 'BROWSER_PAUSED',
        message:
          'The user paused accepting tasks in this browser. Wait for the user to resume; do not retry.',
      });
      return;
    }
    if (m.method === 'task.start') {
      try {
        const input = taskStartSchema.parse(m.params);
        if (!agentStartReady) throw taskStartError('TASK_START_UNSUPPORTED');
        if (!agentStartGrantLive(agentStartGrant)) {
          checkAgentStartExpiry();
          throw taskStartError('TASK_START_DISABLED');
        }
        const revision = agentStartRevision;
        const chatEpoch = chatRevision;
        const binding = agentStartGrant!.binding;
        const check = () => {
          if (
            !agentStartGrantLive(agentStartGrant) ||
            revision !== agentStartRevision ||
            chatEpoch !== chatRevision
          )
            throw taskStartError('TASK_START_REVOKED');
          if (gen !== generation || !state.connected || !loopReady)
            throw taskStartError('EXT_OFFLINE');
        };
        const result = await taskStarts.run(input, async () => {
          check();
          if (
            loop.active ||
            sendingChat ||
            stopTaskPromise ||
            completionPending() ||
            currentControl()
          )
            throw taskStartError('TASK_START_CONFLICT');
          sendingChat = true;
          agentStartPending = true;
          const id = crypto.randomUUID();
          // The tab the user has in front of them when the start arrives. It is
          // pinned like a panel message: no control is taken here, and the Agent
          // borrows it with use-current-tab, which re-checks tab and document.
          const startOnCurrentTab = async () => {
            const win = await chrome.windows
              .getLastFocused({ windowTypes: ['normal'] })
              .catch(() => undefined);
            check();
            const windowId = win?.id;
            if (windowId === undefined) throw taskStartError('TASK_START_NO_TAB');
            if (win!.incognito) throw taskStartError('TASK_START_PAGE_RESTRICTED');
            const [tab] = await chrome.tabs.query({ active: true, windowId });
            check();
            return captureStartTab(tab, windowId, check, (tabId) =>
              captureCurrentPage(id, windowId, tabId),
            );
          };
          // A page an earlier task of this conversation operated (#55). Pinned
          // exactly like the current tab, but found by its recorded tab and
          // document instead of focus: never activated, reloaded or replaced.
          // Like the current tab, no debugger control is taken during the start
          // (the Agent attaches later via use-current-tab), so it cannot lose
          // control the way a URL start can and lostStartCode() does not apply.
          const startOnTaskPage = async (conversation: string, pageRef?: string) => {
            const page = await taskPages.pick(binding, conversation, pageRef);
            check();
            if (!page) throw taskStartError('TASK_START_NO_TASK_PAGE');
            const tab = await resolveTaskPage(page);
            check();
            const windowId = tab.windowId;
            const result = await captureStartTab(tab, windowId, check, (tabId) =>
              captureCurrentPage(id, windowId, tabId),
            );
            // The capture pinned whatever document it read; it must be the recorded one.
            await resolveTaskPage(page);
            check();
            return result;
          };
          // Chrome, not the browser user, ended control of the new task tab (for
          // example a target_closed detach the executor could not reattach, #53).
          // Reporting TASK_START_REVOKED would tell the Agent the user refused.
          const lostStartCode = () =>
            ['target_closed', 'foreign_frame'].includes(lastControlEndReason() ?? '')
              ? 'TASK_START_CONTROL_LOST'
              : 'TASK_START_REVOKED';
          const startInNewTab = async (url: string) => {
            const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
            check();
            if (win.incognito || win.id === undefined) throw taskStartError('TASK_START_CONFLICT');
            const [source] = await chrome.tabs.query({ active: true, windowId: win.id });
            check();
            if (source?.id === undefined || source.incognito)
              throw taskStartError('TASK_START_CONFLICT');
            await createTask({
              sourceTabId: source.id,
              windowId: win.id,
              url,
              taskId: id,
            });
            check();
            const control = currentControl();
            if (!control || control.sessionId !== id) throw taskStartError(lostStartCode());
            return waitForTaskPage(
              control.tabId,
              control.windowId,
              () => {
                check();
                const owned = currentControl();
                if (owned?.sessionId !== id || owned.tabId !== control.tabId)
                  throw taskStartError(lostStartCode());
              },
              () => captureCurrentPage(id, control.windowId, control.tabId),
            );
          };
          try {
            publish();
            // Never fall back from one target to the other: a refused current
            // tab is reported to the Agent, not replaced by a new tab.
            const { context, page } =
              'url' in input
                ? await startInNewTab(input.url)
                : input.target === 'task-page'
                  ? await startOnTaskPage(input.conversation, input.pageRef)
                  : await startOnCurrentTab();
            check();
            const ts = Date.now();
            await appendChat({
              id,
              role: 'user',
              origin: 'agent',
              text: input.prompt,
              ts,
              delivery: 'sent',
              page,
              loopStatus: 'active',
              agentHistory: { status: 'running', startedAt: ts, events: [], dropped: 0 },
            });
            check();
            startDiagnosticTask();
            setRecovery(undefined);
            state.error = '';
            agentStartedTask = id;
            taskPageOwner =
              input.conversation && binding
                ? { taskId: id, binding, conversation: input.conversation }
                : undefined;
            bindTaskDownload(id);
            loop.start(
              id,
              { role: 'user', content: [{ type: 'text', text: input.prompt }] },
              context,
            );
            return { requestId: input.requestId, taskId: id, status: 'started' as const };
          } catch (error) {
            if (downloadGrant?.taskId === id) downloadGrant = undefined;
            forgetPageContext(id);
            if (currentControl()?.sessionId === id)
              await release(true, false, 'panel_stop').catch(() => {});
            const entry = state.chat.find((item) => item.id === id);
            if (entry) {
              entry.loopStatus = 'interrupted';
              if (entry.agentHistory) {
                entry.agentHistory.status = 'interrupted';
                entry.agentHistory.endedAt = Date.now();
              }
              await persistChat().catch(() => {});
            }
            throw error;
          } finally {
            sendingChat = false;
            agentStartPending = false;
            publish();
          }
        });
        reply({ type: 'resp', result });
      } catch (error) {
        reply({
          type: 'error',
          code:
            error instanceof z.ZodError
              ? 'BAD_PARAMS'
              : (error as { code?: string }).code || 'TASK_START_CONFLICT',
          message: 'Browser task could not start',
        });
      }
      return;
    }
    if (m.method === 'task.pages') {
      try {
        const input = taskPagesSchema.parse(m.params);
        if (!agentStartReady) throw taskStartError('TASK_START_UNSUPPORTED');
        if (!agentStartGrantLive(agentStartGrant)) {
          checkAgentStartExpiry();
          throw taskStartError('TASK_START_DISABLED');
        }
        const revision = agentStartRevision;
        const list = await taskPages.list(agentStartGrant!.binding, input.conversation);
        const pages = await Promise.all(list.map(summarizeTaskPage));
        if (revision !== agentStartRevision || !agentStartGrantLive(agentStartGrant))
          throw taskStartError('TASK_START_REVOKED');
        reply({ type: 'resp', result: { pages } });
      } catch (error) {
        reply({
          type: 'error',
          code:
            error instanceof z.ZodError
              ? 'BAD_PARAMS'
              : (error as { code?: string }).code || 'TASK_PAGES_FAILED',
          message: 'Recent task pages unavailable',
        });
      }
      return;
    }
    if (m.method === 'task.append') {
      try {
        const input = taskAppendSchema.parse(m.params);
        if (!taskAppendReady) throw taskAppendError('TASK_APPEND_UNSUPPORTED');
        const appending = appendFollowUp(input);
        if (!appendsInFlight.has(input.appendId)) {
          appendsInFlight.set(input.appendId, appending);
          void appending.catch(() => {}).finally(() => appendsInFlight.delete(input.appendId));
        }
        // Acknowledged only after the reply is persisted and published.
        reply({ type: 'resp', result: await appending });
      } catch (error) {
        const code = (error as { code?: string }).code;
        reply({
          type: 'error',
          code:
            error instanceof z.ZodError
              ? 'BAD_PARAMS'
              : [
                    'TASK_APPEND_UNSUPPORTED',
                    'TASK_UNKNOWN',
                    'TASK_ACTIVE',
                    'TASK_NOT_APPENDABLE',
                    'TASK_TOO_OLD',
                    'TASK_APPEND_LIMIT',
                    'TASK_APPEND_CONFLICT',
                  ].includes(code ?? '')
                ? code
                : 'TASK_APPEND_FAILED',
          message: 'Follow-up was not shown',
        });
      }
      return;
    }
    if (m.method === 'diagnostics.get') {
      try {
        reply({ type: 'resp', result: await getDiagnostics(m.params) });
      } catch (error) {
        reply({
          type: 'error',
          code:
            error instanceof z.ZodError
              ? 'BAD_PARAMS'
              : safeError(error).code === 'DIAGNOSTICS_RESET'
                ? 'DIAGNOSTICS_RESET'
                : 'DIAGNOSTICS_UNAVAILABLE',
          message: 'Diagnostics request failed',
        });
      }
      return;
    }
    if (m.method === 'agent-decision') {
      try {
        if (!state.connected || !loopReady)
          throw Object.assign(new Error('Transport handshake is not ready'), {
            code: 'EXT_OFFLINE',
          });
        const { id, decision, inputId } = z
          .object({
            id: z.string().max(128),
            decision: z.unknown(),
            inputId: z.string().max(128).optional(),
          })
          .strict()
          .parse(m.params);
        reply({ type: 'resp', result: loop.accept(id, decision, inputId) });
      } catch (error) {
        const e = error as { code?: string; message?: string };
        reply({
          type: 'error',
          code: error instanceof z.ZodError ? 'BAD_DECISION' : e.code || 'EXT_ERROR',
          message: e.message?.slice(0, 1500),
        });
      }
      return;
    }
    if (m.method === 'agent-cancel') {
      // Relay gave up waiting on an executing decision. Unknown/stale IDs are a no-op ack.
      const parsed = z
        .object({ id: z.string().max(128), reason: z.string().max(500).optional() })
        .safeParse(m.params);
      if (!parsed.success) {
        reply({ type: 'error', code: 'BAD_PARAMS', message: 'agent-cancel requires an id' });
        return;
      }
      reply({ type: 'resp', result: loop.cancelExecution(parsed.data.id, parsed.data.reason) });
      return;
    }
    reply({
      type: 'error',
      code: 'UNKNOWN_METHOD',
      message: 'Only correlated Agent decisions are accepted',
    });
  }

  // ---------------------------------------------------------------- config
  async function applyConfig(next: RemoteConfig) {
    if (
      next.key !== config.key ||
      next.relayUrl !== config.relayUrl ||
      next.enabled !== config.enabled
    )
      detailed.clear();
    if (config.key && (next.key !== config.key || next.relayUrl !== config.relayUrl))
      await setDiagnosticsEnabled(false);
    const changed =
      next.relayUrl !== config.relayUrl ||
      next.key !== config.key ||
      next.enabled !== config.enabled;
    config = next;
    setNetworkObservationAllowed(config.networkObservationEnabled);
    state.keyId = config.key ? await keyIdOf(config.key) : '';
    snapshot();
    if (!changed) return;
    // In-memory only: boot restores a matching durable grant after this, and
    // panel connection changes clear it through revokeAgentStarts().
    setAgentStartGrant(undefined);
    clearPageContexts();
    disconnect('config changed');
    backoff = BACKOFF_MIN_MS;
    if (!config.enabled) {
      // Kill switch: the owner flipped it, so end any task too.
      idem.cancel();
      await release(true, false, 'config_disabled').catch(() => {});
      state.error = '';
      publish();
      return;
    }
    void connect();
  }

  // Shared by the manual form and Workspace mode: one path into the remote config.
  async function saveConnection(relayUrl: string, key: string, allowEmptyKey = false) {
    const next = remoteConfigSchema.parse({
      relayUrl: relayUrl.trim(),
      key: key.trim(),
      enabled: config.enabled,
      networkObservationEnabled:
        config.networkObservationEnabled &&
        relayUrl.trim() === config.relayUrl &&
        key.trim() === config.key,
      compatibilityEnabled:
        config.compatibilityEnabled &&
        relayUrl.trim() === config.relayUrl &&
        key.trim() === config.key,
    });
    if (!next.relayUrl || (!next.key && !allowEmptyKey))
      throw new Error('ui.error.credentialsRequired');
    // Revoke sharing before persisting a different recipient. A worker
    // suspension between these writes must never expose the old records.
    if (next.key !== config.key || next.relayUrl !== config.relayUrl) {
      config.compatibilityEnabled = false;
      config.networkObservationEnabled = false;
      setNetworkObservationAllowed(false);
      revokeAutomaticRemoval();
      const stopped = revokeAgentStarts();
      const siteAccessCleared = clearSiteAccess();
      detailed.clear();
      await Promise.all([stopped, siteAccessCleared]);
      await setDiagnosticsEnabled(false);
    }
    await diagnosticStorage('write', () => chrome.storage.local.set({ [REMOTE_CONFIG_KEY]: next }));
    await applyConfig(next);
    await initializeSiteAccess(`${config.relayUrl}|${await keyIdOf(config.key)}`);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[LANGUAGE_STORAGE_KEY])
      setWorkerLanguage(changes[LANGUAGE_STORAGE_KEY].newValue);
  });

  // ---------------------------------------------------------------- boot
  const boot = (async () => {
    const mark = (name: StartupMark) => recordStartupMark(name, Date.now() - workerStartedAt);
    await initializeDiagnostics().catch(() => setDiagnosticsEnabled(false).catch(() => {}));
    mark('diagnostics-ready');
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
    await recoverTasks();
    mark('tasks-recovered');
    const saved = await diagnosticStorage('read', () =>
      chrome.storage.local.get([
        REMOTE_CONFIG_KEY,
        REMOTE_BROWSER_ID_KEY,
        REMOTE_CHAT_LOG_KEY,
        LANGUAGE_STORAGE_KEY,
      ]),
    );
    mark('storage-read');
    const storedBrowserId = saved[REMOTE_BROWSER_ID_KEY];
    state.browserId =
      typeof storedBrowserId === 'string' && BROWSER_ID_RE.test(storedBrowserId)
        ? storedBrowserId
        : crypto.randomUUID();
    // Persist before dialing: failure must not create a new identity every reconnect.
    if (state.browserId !== storedBrowserId)
      await diagnosticStorage('write', () =>
        chrome.storage.local.set({ [REMOTE_BROWSER_ID_KEY]: state.browserId }),
      );
    setWorkerLanguage(saved[LANGUAGE_STORAGE_KEY]);
    const cfg = remoteConfigSchema.safeParse(saved[REMOTE_CONFIG_KEY] ?? {});
    const log = z.array(chatEntrySchema).safeParse(saved[REMOTE_CHAT_LOG_KEY] ?? []);
    state.chat = log.success ? log.data.slice(-CHAT_LOG_CAP) : [];
    for (const message of state.chat) {
      if (message.loopStatus === 'active') message.loopStatus = 'interrupted';
      if (message.agentHistory?.status === 'running') {
        message.agentHistory.status = 'interrupted';
        message.agentHistory.endedAt = message.agentHistory.events.at(-1)?.at ?? message.ts;
      }
      if (message.steerStatus === 'pending' || message.steerStatus === 'sent')
        message.steerStatus = 'interrupted';
    }
    await persistChat();
    if (activity.recover()) await persistChat();
    if (state.chat.some((entry) => entry.unread)) await syncUnreadBadge();
    await applyConfig(cfg.success ? cfg.data : remoteConfigSchema.parse({}));
    await initializeSiteAccess(`${config.relayUrl}|${await keyIdOf(config.key)}`);
    // A recycled worker restores an unexpired grant bound to this connection only.
    const restored = await loadAgentStartGrant(
      config.enabled ? agentStartBinding(config.relayUrl, state.keyId) : '',
    ).catch(() => undefined);
    if (restored) setAgentStartGrant(restored);
    // Without a live grant (e.g. it expired while the worker slept) the task
    // pages recorded under it must not outlive it.
    else await taskPages.clear().catch(() => {});
    mark('config-applied');
    const savedWorkspaceUrl = (await chrome.storage.local.get([WORKSPACE_URL_KEY]))[
      WORKSPACE_URL_KEY
    ];
    workspaceUrl = resolveWorkspaceUrl(savedWorkspaceUrl);
    await workspace.init().catch(() => {});
    syncBrowserName();
    mark('workspace-restored');
    if (config.enabled && state.configured) void connect();
    publish();
    mark('boot-complete');
  })();
  void boot.catch((e) => {
    recordLifecycle('runtime-error', { level: 'error', ...safeError(e) });
    state.error = `ui.error.initializationFailed\n${panelErrorMessage(e)}`;
    publish();
  });

  // Chrome 116+ keeps the worker alive on WebSocket traffic (the relay pings
  // every 17s); the alarm is the backstop that re-dials after the worker was
  // recycled while offline. 30s is the MV3 floor.
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== KEEPALIVE_ALARM) return;
    void boot.then(() => {
      expireDiagnostics();
      checkAgentStartExpiry();
      checkTransportFreshness();
      void workspace.heartbeat();
      if (
        !socket &&
        config.enabled &&
        state.configured &&
        !['ui.error.protocolMismatch', 'ui.error.connectionTaken'].includes(state.error)
      )
        void connect();
    });
  });
  // A pending request uses a native action popup; otherwise the toolbar still
  // opens the existing sidebar. Call open directly in the owner's click gesture.
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  chrome.action.onClicked.addListener((tab) => {
    if (typeof tab.windowId === 'number')
      void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  });

  function siteConnection() {
    return `${runtimeEpoch}:${generation}`;
  }

  const siteModeRank = { denied: 0, 'read-only': 1, interactive: 2 } as const;
  function widensSiteAt(
    url: string,
    m: {
      mode: keyof typeof siteModeRank;
      durationMinutes?: number | null;
    },
  ): boolean {
    const current = siteAccessSetting(url);
    if (siteModeRank[m.mode] < siteModeRank[current.mode]) return false;
    // A replaced rule loses its legacy one-time-code flag (#54).
    if (siteLegacyOtpAccess(url)) return false;
    // Without a grant the page follows a default rule, and an expiring grant
    // falls back to that same rule. Only a replaced grant can be cut short.
    if (current.mode === 'denied' || !('expiresAt' in current)) return true;
    if (m.durationMinutes == null) return true;
    const nextExpiry = Date.now() + m.durationMinutes * 60_000;
    return current.expiresAt !== null && nextExpiry >= current.expiresAt;
  }

  async function assertCurrentSite(expected: CurrentSiteTarget) {
    const actual = await currentSiteDocument(expected.windowId);
    if (
      !config.relayUrl ||
      !config.key ||
      !actual ||
      !sameCurrentSite(expected, { ...actual, connection: siteConnection() })
    )
      throw new Error('ui.error.currentSiteChanged');
  }

  // ------------------------------------------- native confirmation popup
  sensitiveAuth.setListener(({ tabId }) => void hideSensitivePopup(tabId));
  // Resolve with the owner's answer, or end the wait as soon as the request is no
  // longer valid. One check every 500 ms covers every way a wait can end without
  // an answer; any failure drops the card and leaves no permission behind.
  const accessState = (request: AuthRequest) =>
    [
      siteAccessMode(request.target.pageUrl),
      siteAccessMode(request.target.frameUrl),
      siteOtpAllowed(request.target.frameUrl),
      sitePasswordAllowed(request.target.frameUrl),
    ].join('|');
  async function confirmStillValid(
    request: AuthRequest,
    start: { taskId: string | undefined; loss: number; access: string },
    ownerInput: () => boolean,
  ): Promise<'valid' | 'site' | 'invalidated' | 'withdrawn' | 'navigated'> {
    if (loop.taskId !== start.taskId) return 'invalidated';
    // A new owner message: the round returns so the Agent can read it.
    if (ownerInput()) return 'invalidated';
    const control = currentControl();
    if (controlLossRevision() !== start.loss || !control || control.tabId !== request.target.tabId)
      return 'withdrawn';
    const tab = await chrome.tabs.get(request.target.tabId).catch(() => undefined);
    if (!tab?.url || originOf(tab.url) !== request.sourceOrigin) return 'navigated';
    if (tab.url.split('#')[0] !== request.target.pageUrl.split('#')[0]) return 'navigated';
    const access = accessState(request);
    if (access !== start.access) {
      // The owner allowed this kind of entry elsewhere (settings page): that is
      // a site answer. Anything else (read-only, revoked) withdraws the request.
      const allowed =
        siteAccessMode(request.target.frameUrl) === 'interactive' &&
        (request.target.kind === 'otp'
          ? siteOtpAllowed(request.target.frameUrl)
          : sitePasswordAllowed(request.target.frameUrl));
      return allowed && !request.mismatch ? 'site' : 'withdrawn';
    }
    const field = await sensitiveTargetState(request.target);
    if (field === 'lost') return 'withdrawn';
    if (field === 'gone') return 'navigated';
    return 'valid';
  }
  async function waitForConfirm(
    request: AuthRequest,
    taskId: string | undefined,
    ownerInput: () => boolean,
  ) {
    const start = { taskId, loss: controlLossRevision(), access: accessState(request) };
    let poll: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    try {
      return await Promise.race([
        sensitiveAuth.wait(request.id),
        new Promise<'invalidated' | 'withdrawn' | 'navigated'>((resolve) => {
          const tick = async () => {
            if (stopped || !sensitiveAuth.pending(request.id)) return;
            const verdict = await confirmStillValid(request, start, ownerInput).catch(
              () => 'withdrawn' as const,
            );
            if (stopped || !sensitiveAuth.pending(request.id)) return;
            if (verdict === 'valid') {
              poll = setTimeout(tick, 500);
              return;
            }
            if (verdict === 'site') {
              // Resolves the waiter with 'site' through the normal path.
              sensitiveAuth.settleFromSidebar(request.targetOrigin, 'site');
              return;
            }
            if (verdict === 'invalidated') sensitiveAuth.invalidateAll('task-or-owner-message');
            else {
              sensitiveAuth.end(request.id, verdict);
              sensitiveAuth.invalidateTab(request.target.tabId, verdict);
            }
            resolve(verdict);
          };
          poll = setTimeout(tick, 500);
        }),
        new Promise<'expired'>((resolve) => {
          expiry = setTimeout(
            () => {
              sensitiveAuth.sweep();
              resolve('expired');
            },
            Math.max(0, request.expiresAt - Date.now()) + 50,
          );
        }),
      ]);
    } finally {
      stopped = true;
      clearTimeout(poll);
      clearTimeout(expiry);
    }
  }
  const invalidateOnNavigation = (details: { tabId: number; frameId: number }) => {
    if (details.frameId === 0) sensitiveAuth.invalidateTab(details.tabId, 'navigation');
  };
  chrome.webNavigation?.onCommitted?.addListener(invalidateOnNavigation);
  chrome.webNavigation?.onHistoryStateUpdated?.addListener(invalidateOnNavigation);
  chrome.tabs?.onRemoved?.addListener((tabId) => sensitiveAuth.invalidateTab(tabId, 'tab-closed'));
  chrome.runtime.onMessage.addListener((raw, sender, reply) => {
    if (!raw || typeof raw !== 'object' || !isConfirmationSender(sender)) return false;
    const message = raw as Record<string, unknown>;
    if (message.type !== CONFIRMATION_READ && message.type !== SENSITIVE_BAR_MESSAGE) return false;
    void (async () => {
      await boot;
      // A native popup owns focus without being a tabs window. currentWindow
      // can then resolve to no normal window; the last focused tabs window is
      // the one underneath the popup.
      const window = await chrome.windows.getLastFocused();
      const [active] = await chrome.tabs.query({ active: true, windowId: window.id });
      if (message.type === CONFIRMATION_READ) {
        const request = sensitiveAuth.pendingRequests().find((r) => r.target.tabId === active?.id);
        // Dynamic toolbar configuration may survive a worker restart even
        // though the in-memory authorization request never does.
        if (!request && typeof active?.id === 'number') void hideSensitivePopup(active.id);
        return {
          ok: true,
          value: request
            ? {
                tabId: request.target.tabId,
                spec: barSpec(request, workerLocale()),
                locale: workerLocale(),
              }
            : null,
        };
      }
      const { id, nonce, decision, tabId } = message;
      const durationMinutes =
        message.durationMinutes === undefined ? SITE_GRANT_MINUTES : message.durationMinutes;
      if (
        typeof id !== 'string' ||
        typeof nonce !== 'string' ||
        typeof tabId !== 'number' ||
        (decision !== 'once' && decision !== 'site' && decision !== 'deny') ||
        (decision === 'site' && !isSiteGrantDuration(durationMinutes))
      )
        return { ok: false, error: 'stale' };
      const pending = sensitiveAuth.verify(id, nonce, tabId);
      if (!pending || active?.id !== tabId) return { ok: false, error: 'stale' };
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab?.url || tab.url.split('#')[0] !== pending.target.pageUrl.split('#')[0])
        return { ok: false, error: 'stale' };
      // The field may have disappeared since the last periodic validity check.
      const field = await sensitiveTargetState(pending.target).catch(() => 'lost' as const);
      if (field !== 'present') {
        sensitiveAuth.end(id, field === 'gone' ? 'navigated' : 'withdrawn');
        sensitiveAuth.invalidateTab(tabId, field === 'gone' ? 'navigation' : 'withdrawn');
        return { ok: false, error: 'stale' };
      }
      // A navigation, task cancellation or sidebar answer during an await wins.
      if (!sensitiveAuth.verify(id, nonce, tabId)) return { ok: false, error: 'stale' };
      if (decision === 'site' && !pending.mismatch) {
        try {
          await grantSiteCredential(pending.targetOrigin, durationMinutes as number | null);
        } catch (error) {
          sensitiveAuth.decide(id, nonce, 'deny', tabId);
          sensitiveAuth.invalidateTab(tabId, 'deny');
          state.error = panelErrorMessage(error);
          publish();
          return { ok: false, error: 'failed' };
        }
        if (state.siteAccessSuggestion?.sensitive) state.siteAccessSuggestion = undefined;
        clearPageContexts();
        publish();
      }
      const result = sensitiveAuth.decide(id, nonce, decision, tabId);
      if ((result.ok && result.decision === 'deny') || (!result.ok && result.reason === 'mismatch'))
        sensitiveAuth.invalidateTab(tabId, 'deny');
      if (result.ok || (!result.ok && result.reason === 'mismatch'))
        void hideSensitivePopup(tabId, id);
      return result.ok ? { ok: true } : { ok: false, error: 'stale' };
    })().then(reply, () => reply({ ok: false, error: 'unavailable' }));
    return true;
  });

  // ---------------------------------------------------------------- panel
  chrome.runtime.onMessage.addListener((raw, sender, reply) => {
    if (!isPanelSender(sender)) return false;
    const parsed = remoteRequestSchema.safeParse(raw);
    if (!parsed.success) return false;
    const run = async () => {
      await boot;
      checkTransportFreshness();
      const m = parsed.data;
      switch (m.type) {
        case 'remote-current-site': {
          const connection = siteConnection();
          const page = await currentSiteDocument(m.windowId);
          if (
            !state.configured ||
            !page ||
            connection !== siteConnection() ||
            siteAccessState().recoveryRequired
          )
            return null;
          const { url, ...target } = page;
          return { target: { ...target, connection }, ...siteAccessSetting(url) };
        }
        case 'remote-current-site-grant': {
          const check = () => assertCurrentSite(m.target);
          await check();
          // Widening the current site keeps the running task so the Agent can
          // retry. Anything that narrows access still stops it first.
          // Check both the open page and the origin root the grant replaces.
          const page = await currentSiteDocument(m.target.windowId);
          const widens = !!page && widensSiteAt(page.url, m) && widensSiteAt(m.target.origin, m);
          if (!widens) {
            idem.cancel();
            await release(true, false, 'consent_changed');
          }
          await grantSiteAccess(
            m.target.origin,
            m.mode,
            m.mode === 'denied' ? null : m.durationMinutes,
            'origin',
            check,
          );
          state.siteAccessSuggestion = undefined;
          clearPageContexts();
          publish();
          return snapshot();
        }
        case 'remote-site-access-grant':
          // Stop an in-flight operation before a permission is downgraded.
          idem.cancel();
          await release(true, false, 'consent_changed');
          await grantSiteAccess(m.origin, m.mode, m.durationMinutes, m.matchType ?? 'origin');
          clearPageContexts();
          publish();
          return snapshot();
        case 'remote-site-access-revoke': {
          const revoked = revokeSiteAccess(m.id);
          // Persistence may reject before debugger cleanup finishes.
          void revoked.catch(() => {});
          idem.cancel();
          clearPageContexts();
          try {
            await release(true, false, 'consent_changed');
            await revoked;
          } finally {
            publish();
          }
          return snapshot();
        }
        case 'remote-site-credential-grant': {
          const check = async () => {
            await assertCurrentSite(m.target);
            // Only the page itself or the frame origin refused on it may be named.
            const suggestion = state.siteAccessSuggestion;
            if (
              m.origin !== m.target.origin &&
              !(
                suggestion?.credentialOrigin === m.origin &&
                sameCurrentSite(suggestion.target, m.target)
              )
            )
              throw new Error('ui.error.currentSiteChanged');
          };
          await check();
          // Widening only: the running task continues and the Agent can retry.
          await grantSiteCredential(m.origin, m.durationMinutes, check);
          const asked = state.siteAccessSuggestion;
          // A pending in-page card for this origin is answered too: the waiting
          // task gets exactly one note, from the card's waiter.
          if (sensitiveAuth.settleFromSidebar(m.origin, 'site'))
            state.siteAccessSuggestion = undefined;
          else if (asked?.sensitive && sameCurrentSite(asked.target, m.target))
            loop.noteForAgent(loop.taskId, credentialNote('allowed', m.origin, m.durationMinutes));
          clearPageContexts();
          publish();
          return snapshot();
        }
        case 'remote-site-credential-add':
          // Widening only: the running task continues.
          await grantSiteCredential(m.origin, m.durationMinutes);
          clearPageContexts();
          publish();
          return snapshot();
        case 'remote-site-credential-revoke': {
          const revoked = revokeSiteCredential(m.id);
          void revoked.catch(() => {});
          idem.cancel();
          clearPageContexts();
          try {
            await release(true, false, 'consent_changed');
            await revoked;
          } finally {
            publish();
          }
          return snapshot();
        }
        case 'remote-site-credential-dismiss': {
          // Panel-only: no permission changes, and the task keeps running.
          const asked = state.siteAccessSuggestion;
          if (asked?.sensitive && sameCurrentSite(asked.target, m.target)) {
            state.siteAccessSuggestion = undefined;
            const origin = asked.credentialOrigin ?? asked.target.origin;
            if (!sensitiveAuth.settleFromSidebar(origin, 'deny'))
              loop.noteForAgent(loop.taskId, credentialNote('declined', origin));
          }
          publish();
          return snapshot();
        }
        case 'remote-site-access-reset': {
          idem.cancel();
          clearPageContexts();
          await release(true, false, 'consent_changed');
          await clearSiteAccess();
          publish();
          return snapshot();
        }
        case 'remote-site-access-default': {
          const updated = updateDefaultSiteRule(m.id, m.enabled, m.mode);
          void updated.catch(() => {});
          idem.cancel();
          clearPageContexts();
          try {
            await release(true, false, 'consent_changed');
            await updated;
          } finally {
            publish();
          }
          return snapshot();
        }
        case 'remote-detailed-set-enabled':
          if (m.enabled) detailed.enable();
          else detailed.clear();
          return snapshot();
        case 'remote-detailed-preview':
          return incidentPreview(m.consent);
        case 'remote-detail-share-prepare': {
          const result = await sharing.prepare(incidentPreview(m.consent), shareContext());
          if (!detailed.validExport(m.consent)) {
            sharing.revoke();
            throw new Error('ui.error.detailedExpired');
          }
          return result;
        }
        case 'remote-detail-share-grant':
          return sharing.grant(m.id, shareContext());
        case 'remote-detail-share-revoke':
          sharing.revoke();
          return { revoked: true };
        case 'remote-detailed-validate':
          return { valid: detailed.validExport(m.consent) };
        case 'remote-detailed-event':
          return { accepted: detailed.append(m.consent, 'sidepanel', m.event, detailedContext()) };
        case 'remote-diagnostics-event':
          return { accepted: acceptPanelDiagnostic(m.consent, m.event) };
        case 'remote-diagnostics-set-enabled':
          await setDiagnosticsEnabled(m.enabled);
          publish();
          return snapshot();
        case 'remote-state':
          return snapshot();
        case 'remote-network-stop':
          stopNetworkObservation();
          return snapshot();
        case 'remote-network-set-enabled': {
          const next = { ...config, networkObservationEnabled: m.enabled };
          if (!m.enabled) {
            config = next;
            setNetworkObservationAllowed(false);
            publish();
          }
          await diagnosticStorage('write', () =>
            chrome.storage.local.set({ [REMOTE_CONFIG_KEY]: next }),
          );
          config = next;
          setNetworkObservationAllowed(m.enabled);
          publish();
          return snapshot();
        }
        case 'remote-compatibility-set-enabled': {
          const next = { ...config, compatibilityEnabled: m.enabled };
          // Revoke immediately even when persisting the new choice fails.
          if (!m.enabled) {
            config = next;
            revokeAutomaticRemoval();
            publish();
          }
          await diagnosticStorage('write', () =>
            chrome.storage.local.set({ [REMOTE_CONFIG_KEY]: next }),
          );
          config = next;
          publish();
          return snapshot();
        }
        case 'remote-agent-start-set-enabled':
          if (!m.enabled) await revokeAgentStarts();
          else {
            const binding = agentStartBinding(config.relayUrl, state.keyId);
            if (!config.enabled || !binding) throw new Error('ui.error.credentialsRequired');
            const grant = createAgentStartGrant(binding, m.durationMinutes);
            // Persist first: the grant is never active without its durable binding.
            await saveAgentStartGrant(grant);
            setAgentStartGrant(grant);
          }
          publish();
          return snapshot();
        case 'remote-save': {
          // (Already serialized as a consent mutation; saveConnection is called directly.)
          // Manual URL + Key is a separate mode: leaving Workspace mode forgets its session.
          await saveConnection(m.relayUrl, m.key);
          if (workspace.current()) await workspace.forgetLocal();
          return snapshot();
        }
        case 'workspace-sign-in':
          await workspaceSignIn({
            baseUrl: workspaceUrl,
            redirectUri: chrome.identity.getRedirectURL(),
            launch: (url) => chrome.identity.launchWebAuthFlow({ url, interactive: true }),
            fetch: (...args) => fetch(...args),
            tokens: workspaceTokens,
          });
          await workspace.setAuth('signed-in');
          void workspace.loadAgents();
          return snapshot();
        case 'workspace-sign-out':
          await workspace.signedOut();
          await workspaceSignOut({
            baseUrl: workspaceUrl,
            fetch: (...args) => fetch(...args),
            tokens: workspaceTokens,
          });
          return snapshot();
        case 'workspace-agents':
          void workspace.loadAgents();
          return snapshot();
        case 'workspace-connect':
          // Long-running (Agent preparation): progress is published as state.
          void workspace.connect(m).catch(() => publish());
          return snapshot();
        case 'workspace-reconnect':
          void workspace.reconnect().catch(() => publish());
          return snapshot();
        case 'workspace-revoke':
          await workspace.revoke();
          return snapshot();
        case 'workspace-cancel':
          await workspace.cancel();
          return snapshot();
        case 'workspace-rename':
          await workspace.rename(m.browserName);
          return snapshot();
        case 'workspace-set-url': {
          // Only a build-configured environment can be selected.
          const next = normalizeWorkspaceUrl(m.url);
          if (!next || !workspaceEnvs().some((env) => env.url === next))
            throw new Error('ui.error.workspaceUrlInvalid');
          if (next !== workspaceUrl) {
            if (workspace.current()) await workspace.signedOut();
            workspaceUrl = next;
            await chrome.storage.local.set({ [WORKSPACE_URL_KEY]: next });
            await workspace.setAuth(await workspaceTokens.status());
          }
          return snapshot();
        }
        case 'remote-set-enabled': {
          if (config.enabled !== m.enabled) {
            const stopped = revokeAgentStarts();
            detailed.clear();
            await stopped;
          }
          const next = { ...config, enabled: m.enabled };
          await diagnosticStorage('write', () =>
            chrome.storage.local.set({ [REMOTE_CONFIG_KEY]: next }),
          );
          await applyConfig(next);
          return snapshot();
        }
        case 'remote-set-paused': {
          const next = { ...config, paused: m.paused };
          // Persist first so a worker restart can never silently resume.
          await diagnosticStorage('write', () =>
            chrome.storage.local.set({ [REMOTE_CONFIG_KEY]: next }),
          );
          config = next;
          if (m.paused && (loop.active || agentStartPending)) await stopCurrentTask();
          publish();
          return snapshot();
        }
        case 'remote-chat-send': {
          if (config.paused) throw new Error('ui.error.browserPausedError');
          if (!state.connected || !loopReady) throw new Error('ui.error.messageNotSent');
          if (completionPending()) throw new Error('ui.error.taskCompletionPending');
          const text = messageText(m.message).trim();
          if (!text) throw new Error('ui.error.emptyMessage');
          if (sendingChat || stopTaskPromise) throw new Error('ui.error.chatBusy');
          if (loop.active && !state.steeringSupported) throw new Error('ui.error.steerUnsupported');
          const attachments = messageAttachments(m.message);
          if (!attachmentsReady && attachments.some((a) => a.type !== 'quote'))
            throw new Error('ui.error.attachmentsUnsupported');
          sendingChat = true;
          try {
            const gen = generation;
            const revision = chatRevision;
            const originalTask = loop.taskId;
            publish();
            if (gen !== generation || revision !== chatRevision || !loopReady)
              throw new Error('ui.error.sendFailed');
            const id = crypto.randomUUID();
            const ts = Date.now();
            const { context, page, restrictedSite } = await captureCurrentPage(
              id,
              m.windowId,
              m.tabId,
              attachments.filter((a) => a.type === 'quote').map(attachmentSelection),
            );
            if (gen !== generation || revision !== chatRevision || !loopReady) {
              forgetPageContext(id);
              throw new Error('ui.error.sendFailed');
            }
            if (loop.settling) await loop.settling;
            if (completionPending()) {
              forgetPageContext(id);
              throw new Error('ui.error.taskCompletionPending');
            }
            if (
              gen !== generation ||
              revision !== chatRevision ||
              !loopReady ||
              (loop.active && loop.taskId !== originalTask)
            ) {
              forgetPageContext(id);
              throw new Error('ui.error.sendFailed');
            }
            if (loop.active) {
              let taskId: string;
              try {
                taskId = loop.steer(id, m.message, context);
                downloadGrant = undefined;
              } catch (error) {
                forgetPageContext(id);
                throw error;
              }
              await appendChat({
                id,
                role: 'user',
                text,
                ts,
                delivery: 'sent',
                page,
                taskId,
                steerStatus: 'pending',
                ...(attachments.length
                  ? { attachments: storedAttachments(attachments, m.imagePreviews) }
                  : {}),
              }).catch(() => {
                // The update has already been sent. A history-write failure
                // must not invite a retry that applies the same intent twice.
                state.error = 'ui.error.chatSaveFailed';
                publish();
              });
              return snapshot();
            }
            await appendChat({
              id,
              role: 'user',
              text,
              ts,
              delivery: 'sent',
              page,
              ...(attachments.length
                ? { attachments: storedAttachments(attachments, m.imagePreviews) }
                : {}),
              loopStatus: 'active',
              agentHistory: { status: 'running', startedAt: ts, events: [], dropped: 0 },
            });
            if (gen !== generation || revision !== chatRevision || !loopReady) {
              forgetPageContext(id);
              const message = state.chat.find((entry) => entry.id === id);
              if (message) {
                message.loopStatus = 'interrupted';
                if (message.agentHistory) {
                  message.agentHistory.status = 'interrupted';
                  message.agentHistory.endedAt = Date.now();
                }
                await persistChat();
              }
              throw new Error('ui.error.sendFailed');
            }
            startDiagnosticTask();
            try {
              setRecovery(undefined);
              state.error = '';
              state.siteAccessSuggestion = undefined;
              if (restrictedSite && !siteAccessState().recoveryRequired) {
                const { url: _url, ...target } = restrictedSite;
                state.siteAccessSuggestion = {
                  target: { ...target, connection: siteConnection() },
                };
              }
              bindTaskDownload(id);
              loop.start(id, m.message, context);
            } catch (error) {
              downloadGrant = undefined;
              endDiagnosticTask('interrupted', true);
              throw error;
            }
            return snapshot();
          } finally {
            sendingChat = false;
            publish();
          }
        }
        case 'remote-chat-read':
          await markChatRead();
          return snapshot();
        case 'remote-chat-clear':
          if (loop.active) {
            cancelLoop('stopped');
            await completeTask();
          }
          preview.clear();
          state.chat = [];
          state.siteAccessSuggestion = undefined;
          await persistChat();
          await syncUnreadBadge();
          publish();
          return snapshot();
        case 'remote-reveal':
          await revealTask();
          return snapshot();
        case 'remote-preview-reveal':
          await preview.reveal();
          return snapshot();
        case 'remote-stop':
          await stopCurrentTask();
          return snapshot();
      }
    };
    // A second panel must not re-enable sharing between recipient revocation
    // and the durable connection update. Serialize these whole transactions.
    const mutatesConsent = [
      'remote-current-site-grant',
      'remote-site-access-grant',
      'remote-site-access-revoke',
      'remote-site-credential-grant',
      'remote-site-credential-add',
      'remote-site-credential-revoke',
      'remote-site-access-reset',
      'remote-site-access-default',
      'remote-agent-start-set-enabled',
      'remote-compatibility-set-enabled',
      'remote-network-set-enabled',
      'remote-network-stop',
      'remote-save',
      'remote-set-enabled',
      'remote-set-paused',
      'remote-diagnostics-set-enabled',
      'remote-detailed-set-enabled',
      'remote-detail-share-prepare',
      'remote-detail-share-grant',
      'remote-detail-share-revoke',
    ].includes(parsed.data.type);
    const pending = mutatesConsent ? panelMutations.catch(() => {}).then(run) : run();
    if (mutatesConsent) panelMutations = pending;
    void pending.then(
      (value) => reply({ ok: true, value }),
      (e) => {
        const message =
          e instanceof z.ZodError
            ? e.issues.map((i) => i.message).join('；')
            : panelErrorMessage(e);
        reply({ ok: false, error: message });
      },
    );
    return true;
  });
}
