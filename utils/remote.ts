// zylos-remote transport: shared constants, storage shapes and panel messages.
//
// The extension dials out to a zylos-browser-remote relay with `relayUrl + key`
// and nothing else. The relay is a pipe; every safety decision is made here.
import { uploadAckSchema, uploadLimitsSchema } from './upload-transport';
import { z } from 'zod';
import { detailStateSchema, detailEventSchema } from './detailed-diagnostics';
import {
  agentActivityFrameSchema,
  agentActivitySchema,
  agentHistorySchema,
} from './agent-activity';
import { pageSelectionSchema } from './page-selection';
import { storedAttachmentsSchema, selectionAttachment, imagePreviewsSchema } from './attachments';
import { userMessageSchema } from './agent-message';
import { taskNoticeSchema } from './task-notice';
import { panelDiagnosticSchema } from './diagnostics-schema';
import { currentSiteTargetSchema } from './current-site-access';
import {
  originSchema,
  siteAccessStateSchema,
  siteCredentialDurationSchema,
  siteDurationSchema,
} from './site-access';
import { agentStartDurationSchema } from './agent-start-grant';
import { workspaceViewSchema } from './workspace/connector';

export const REMOTE_SUBPROTOCOL = 'zylos-browser-remote.v3';
export const REMOTE_KEY_PROTO_PREFIX = 'key.';
export const MAX_CHAT_TEXT = 8000;
export const CHAT_LOG_CAP = 200;
export const REPLY_NOTICE_MS = 120_000;

// '' means "not configured yet"; anything else must be well-formed.
export const remoteConfigSchema = z.object({
  relayUrl: z
    .union([z.literal(''), z.string().regex(/^wss?:\/\/[^\s]+$/, 'ui.error.invalidRelayUrl')])
    .default(''),
  key: z
    .union([z.literal(''), z.string().regex(/^[a-f0-9]{32,128}$/, 'ui.error.invalidKey')])
    .default(''),
  enabled: z.boolean().default(true),
  compatibilityEnabled: z.boolean().default(false),
  networkObservationEnabled: z.boolean().default(false),
  // Owner paused accepting Agent work; stays connected. Never auto-resumes.
  paused: z.boolean().default(false),
});
export type RemoteConfig = z.infer<typeof remoteConfigSchema>;
export const REMOTE_CONFIG_KEY = 'remoteConfig';
// One random identity per installation/profile. Never sync it between devices.
export const REMOTE_BROWSER_ID_KEY = 'remoteBrowserId';
export const INSTANCE_CAPABILITY = 'browser-instance-v1';
export const INTERRUPT_CAPABILITY = 'agent-interrupt-v1';
export const RESUME_CAPABILITY = 'task-resume-v1';
export const RECOVERY_WINDOW_MS = 120_000;
export const BROWSER_ID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const REMOTE_CHAT_LOG_KEY = 'remoteChatLog';

// Keep tool history small: never persist raw arguments, page output or images.
export const TOOL_STEPS_CAP = 200;
export const toolStepSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  method: z.string().max(128),
  target: z.string().max(240).optional(),
  // Optional user-facing phase description; never copied from Agent memory.
  summary: z.string().max(160).optional(),
  status: z.enum(['queued', 'running', 'success', 'error', 'cancelled', 'interrupted']),
  queuedAt: z.number(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  errorCode: z.string().max(64).optional(),
  replayed: z.boolean().optional(),
  recovered: z.boolean().optional(),
});
export const toolRunSchema = z.object({
  status: z.enum(['running', 'completed', 'stopped', 'interrupted']),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  total: z.number().int(),
  failed: z.number().int(),
  recovered: z.number().int().nonnegative().optional(),
  steps: z.array(toolStepSchema).max(TOOL_STEPS_CAP),
});
export type ToolStep = z.infer<typeof toolStepSchema>;
export type ToolRun = z.infer<typeof toolRunSchema>;

export const chatEntrySchema = z
  .object({
    id: z.string().max(128).optional(),
    role: z.enum(['user', 'assistant', 'system']),
    // Set when a connected Agent supplied this prompt through task.start.
    origin: z.literal('agent').optional(),
    text: z.string().max(MAX_CHAT_TEXT),
    notice: taskNoticeSchema.optional(),
    ts: z.number().int(),
    delivery: z.enum(['sent', 'queued', 'failed', 'unknown']).optional(),
    deliveryError: z.string().optional(),
    final: z.boolean().optional(),
    // An Agent reply added after taskId's request ended (agent-task-append-v1).
    followUp: z.boolean().optional(),
    // Arrived while the side panel was closed; cleared when the panel shows it.
    unread: z.boolean().optional(),
    taskId: z.string().max(128).optional(),
    steerStatus: z.enum(['pending', 'sent', 'applied', 'interrupted']).optional(),
    loopStatus: z.enum(['active', 'done', 'blocked', 'interrupted', 'stopped']).optional(),
    page: z.object({ title: z.string(), url: z.string(), status: z.string() }).optional(),
    selection: pageSelectionSchema.optional(),
    attachments: storedAttachmentsSchema.optional(),
    toolRun: toolRunSchema.optional(),
    agentHistory: agentHistorySchema.optional(),
  })
  .transform(({ selection, ...entry }) => ({
    ...entry,
    // Read old local histories once; all new messages use attachments exclusively.
    ...(entry.attachments
      ? {}
      : selection
        ? {
            attachments: [
              selectionAttachment(
                selection,
                `${String(entry.id || entry.ts).slice(0, 100)}-selection`,
              ),
            ],
          }
        : {}),
  }));
export type ChatEntry = z.infer<typeof chatEntrySchema>;

export const remoteStateSchema = z.object({
  siteAccess: siteAccessStateSchema.optional(),
  siteAccessRevision: z.number().int().optional(),
  siteAccessSuggestion: z
    .object({
      target: currentSiteTargetSchema,
      mode: z.enum(['read-only', 'interactive']).optional(),
      // Human-readable summary of the blocked task action, without page contents.
      action: z.string().max(160).optional(),
      // A password/key/OTP field was refused on this page (#68).
      sensitive: z.literal(true).optional(),
      // The exact origin of the frame whose field was refused; may differ from
      // the top page for an embedded login frame. This is what gets authorized.
      credentialOrigin: originSchema.optional(),
    })
    .optional(),
  detailedSharing: z
    .object({
      phase: z.enum(['idle', 'prepared', 'authorized', 'consumed', 'expired', 'revoked']),
      expiresAt: z.number(),
    })
    .optional(),
  detailedDiagnostics: detailStateSchema.optional(),
  diagnosticsEnabled: z.boolean().optional(),
  agentStartEnabled: z.boolean().optional(),
  paused: z.boolean().optional(),
  /** Grant expiry; null = until turned off. Absent when not granted. */
  agentStartExpiresAt: z.number().nullable().optional(),
  compatibilityEnabled: z.boolean().optional(),
  networkObservationEnabled: z.boolean().optional(),
  networkObservation: z.object({ origin: z.string(), expiresAt: z.number() }).optional(),
  diagnosticsConsent: z.string().optional(),
  configured: z.boolean(),
  enabled: z.boolean(),
  connected: z.boolean(),
  connecting: z.boolean(),
  recovery: z.enum(['disconnected', 'reconnecting', 'restored', 'failed']).optional(),
  error: z.string(),
  keyId: z.string(),
  browserId: z.string().default(''),
  /** "macOS · arm64 · Chrome 142": the platform hint also sent to the relay. */
  platformLabel: z.string().optional(),
  endpointId: z.string().default(''),
  relayHost: z.string(),
  relayUrl: z.string(),
  agentActivity: agentActivitySchema.optional(),
  loopActive: z.boolean().optional(),
  chatBusy: z.boolean().optional(),
  completionPending: z.boolean().optional(),
  steeringSupported: z.boolean().optional(),
  stopping: z.boolean().optional(),
  task: z
    .object({
      sessionId: z.string(),
      phase: z.enum(['running', 'ready', 'paused', 'finished']),
      tabId: z.number().int(),
      tabCount: z.number().int(),
      url: z.string(),
      title: z.string(),
    })
    .nullable(),
  chat: z.array(chatEntrySchema),
  /** OpenMax Workspace mode; never carries tokens or the Key. */
  workspace: workspaceViewSchema.optional(),
});
export type RemoteState = z.infer<typeof remoteStateSchema>;

export const initialRemoteState: RemoteState = {
  configured: false,
  enabled: true,
  connected: false,
  connecting: false,
  error: '',
  keyId: '',
  browserId: '',
  endpointId: '',
  relayHost: '',
  relayUrl: '',
  task: null,
  chat: [],
};

// Panel -> background. Only the bundled sidepanel may send these.
export const remoteRequestSchema = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('remote-current-site'), windowId: z.number().int().nonnegative() })
    .strict(),
  z
    .object({
      type: z.literal('remote-current-site-grant'),
      target: currentSiteTargetSchema,
      mode: z.enum(['denied', 'read-only', 'interactive']),
      durationMinutes: siteDurationSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('remote-site-access-grant'),
      origin: z.string().max(2048),
      mode: z.enum(['denied', 'read-only', 'interactive']),
      matchType: z.enum(['origin', 'domain', 'domain-regex']).optional(),
      durationMinutes: siteDurationSchema,
    })
    .strict(),
  z.object({ type: z.literal('remote-site-access-revoke'), id: z.string().uuid() }).strict(),
  // Owner-only credential entry (password/key/OTP, #68), separate from the site rule.
  // `origin` is the current page's origin or the refused frame's origin suggested for it.
  z
    .object({
      type: z.literal('remote-site-credential-grant'),
      target: currentSiteTargetSchema,
      origin: originSchema,
      durationMinutes: siteCredentialDurationSchema,
    })
    .strict(),
  // Settings page: grant credential entry for a typed exact origin (no open page needed).
  // `durationMinutes: null` is long-term (until revoked) for both grant messages.
  z
    .object({
      type: z.literal('remote-site-credential-add'),
      origin: originSchema,
      durationMinutes: siteCredentialDurationSchema,
    })
    .strict(),
  z.object({ type: z.literal('remote-site-credential-revoke'), id: z.string().uuid() }).strict(),
  // Sidebar "不允许" on a credential request: clears the panel prompt only; no
  // permission changes and the running task continues (the Agent is told).
  z
    .object({ type: z.literal('remote-site-credential-dismiss'), target: currentSiteTargetSchema })
    .strict(),
  z.object({ type: z.literal('remote-site-access-reset') }).strict(),
  z
    .object({
      type: z.literal('remote-site-access-default'),
      id: z.string().min(1).max(100),
      enabled: z.boolean(),
      mode: z.enum(['denied', 'read-only', 'interactive']),
    })
    .strict(),
  z
    .object({
      type: z.literal('remote-agent-start-set-enabled'),
      enabled: z.boolean(),
      // Minutes like site rules; omitted = default seven days, null = until turned off.
      durationMinutes: agentStartDurationSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('remote-compatibility-set-enabled'),
      enabled: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('remote-network-set-enabled'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('remote-network-stop') }).strict(),
  z.object({ type: z.literal('remote-detailed-set-enabled'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('remote-detailed-preview'), consent: z.string().uuid() }).strict(),
  z.object({ type: z.literal('remote-detail-share-prepare'), consent: z.string().uuid() }).strict(),
  z.object({ type: z.literal('remote-detail-share-grant'), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal('remote-detail-share-revoke') }).strict(),
  z.object({ type: z.literal('remote-detailed-validate'), consent: z.string().uuid() }).strict(),
  z
    .object({
      type: z.literal('remote-detailed-event'),
      consent: z.string().uuid(),
      event: detailEventSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('remote-diagnostics-event'),
      consent: z.string().uuid(),
      event: panelDiagnosticSchema,
    })
    .strict(),
  z.object({ type: z.literal('remote-diagnostics-set-enabled'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('remote-state') }).strict(),
  z.object({ type: z.literal('remote-save'), relayUrl: z.string(), key: z.string() }).strict(),
  z.object({ type: z.literal('remote-set-enabled'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('remote-set-paused'), paused: z.boolean() }).strict(),
  z.object({ type: z.literal('workspace-sign-in') }).strict(),
  z.object({ type: z.literal('workspace-sign-out') }).strict(),
  z.object({ type: z.literal('workspace-agents') }).strict(),
  z
    .object({
      type: z.literal('workspace-connect'),
      agentMemberId: z.string().min(1).max(128),
      agentName: z.string().max(200),
      browserName: z.string().min(1).max(100),
      confirm: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('workspace-reconnect') }).strict(),
  z.object({ type: z.literal('workspace-revoke') }).strict(),
  z.object({ type: z.literal('workspace-cancel') }).strict(),
  z
    .object({ type: z.literal('workspace-rename'), browserName: z.string().min(1).max(100) })
    .strict(),
  z.object({ type: z.literal('workspace-set-url'), url: z.string().max(512) }).strict(),
  z
    .object({
      type: z.literal('remote-chat-send'),
      message: userMessageSchema,
      imagePreviews: imagePreviewsSchema.optional(),
      windowId: z.number().int().nonnegative().optional(),
      tabId: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z.object({ type: z.literal('remote-chat-clear') }).strict(),
  z.object({ type: z.literal('remote-chat-read') }).strict(),
  z.object({ type: z.literal('remote-reveal') }).strict(),
  z.object({ type: z.literal('remote-preview-reveal') }).strict(),
  z.object({ type: z.literal('remote-stop') }).strict(),
]);
export type RemoteRequest = z.infer<typeof remoteRequestSchema>;

// Relay -> extension frames.
export const relayFrameSchema = z.discriminatedUnion('type', [
  agentActivityFrameSchema,
  z.object({
    type: z.literal('task-ack'),
    deliveryId: z.string().uuid(),
    runtimeEpoch: z.string().uuid(),
  }),
  z.object({
    type: z.literal('agent-stop-result'),
    taskId: z.string().min(1).max(128),
    ok: z.boolean(),
    code: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal('ready'),
    capabilities: z.array(z.string()).max(32),
    endpointId: z.string().max(80).optional(),
    runtimeEpoch: z.string().uuid().optional(),
    recoveryWindowMs: z.number().int().positive().optional(),
    upload: uploadLimitsSchema.optional(),
    resume: z
      .object({
        status: z.enum(['fresh', 'resumed', 'rejected']),
        category: z
          .enum([
            'state_missing',
            'capability_missing',
            'runtime_changed',
            'task_mismatch',
            'invalid_resume',
            'request_mismatch',
            'state_expired',
          ])
          .optional(),
        reason: z.string().max(128).optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('agent-status'),
    requestId: z.string().max(128),
    state: z.string(),
    code: z.string().optional(),
  }),
  z.object({
    type: z.literal('agent-input-status'),
    taskId: z.string().max(128),
    inputId: z.string().max(128),
    state: z.string(),
    code: z.string().optional(),
  }),
  z.object({ type: z.literal('ping'), ts: z.number().optional() }),
  uploadAckSchema,
  z.object({
    type: z.literal('req'),
    id: z.number().int(),
    method: z.string().max(128),
    params: z.record(z.unknown()).default({}),
    requestId: z.string().max(128).optional(),
    deadline: z.number().int().optional(),
  }),
]);
export type RelayFrame = z.infer<typeof relayFrameSchema>;

/** keyId = first 12 hex of sha256(key); the relay derives the same value. */
export async function keyIdOf(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 12);
}

export function relayHostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
