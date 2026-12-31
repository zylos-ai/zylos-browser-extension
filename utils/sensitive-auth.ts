// In-page sensitive-auth confirmation (#79): one shared state for OTP and password
// fields, plus explicit confirmation of irreversible clicks.
//
// The extension refuses a sensitive action (SENSITIVE_INPUT), then asks the owner in
// a bar rendered next to the page. The owner may allow exactly one bound action,
// allow the site (an existing revocable, expiring credential rule, created by the
// caller), or deny. Everything else — deny, timeout, navigation, a different target
// element — leaves the action blocked. A source/target site mismatch is blocked by
// default: the card is red and only an explicit one-time allow can lift it.
//
// Nothing here ever sees or stores the sensitive value. Audit entries record scope
// (origin, kind, decision, reason) only.

export type SensitiveKind = 'otp' | 'password' | 'irreversible';
export type AuthDecision = 'once' | 'site' | 'deny';

/** The single action a one-time grant is bound to. */
export type AuthTarget = {
  tabId: number;
  /** Top-level document URL (fragment ignored). */
  pageUrl: string;
  /** URL of the frame that owns the target element (fragment ignored). */
  frameUrl: string;
  /** CDP backend node of the target element; a replaced element gets a new id. */
  backendNodeId: number;
  kind: SensitiveKind;
};

export type AuthRequest = {
  id: string;
  /** Shared only with the bar's isolated world; a page cannot forge a decision. */
  nonce: string;
  /** Origin of the page the task is working on. */
  sourceOrigin: string;
  /** Origin of the frame that owns the target field or button. */
  targetOrigin: string;
  target: AuthTarget;
  /** Short, value-free description of the target input (label/role). */
  targetLabel: string;
  /** Value-free content summary ("one-time code", "password", "click: Register"). */
  summary: string;
  mismatch: boolean;
  createdAt: number;
  expiresAt: number;
};

export type AuditEntry = {
  at: number;
  action: 'request' | 'allow-once' | 'allow-site' | 'deny' | 'consume' | 'invalidate' | 'blocked';
  origin: string;
  kind: SensitiveKind;
  reason?: string;
};

type OnceGrant = { requestId: string; origin: string; target: AuthTarget; expiresAt: number };

export const REQUEST_TIMEOUT_MS = 2 * 60_000;
export const ONCE_GRANT_TTL_MS = 2 * 60_000;
export const SITE_GRANT_MINUTES = 60;
const MAX_AUDIT = 200;

const stripHash = (url: string) => {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return '';
  }
};
export const originOf = (url: string) => {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
};
// OTP and password share one sensitive-auth state; irreversible clicks are separate.
const group = (kind: SensitiveKind) => (kind === 'irreversible' ? 'irreversible' : 'credential');

function sameTarget(a: AuthTarget, b: AuthTarget) {
  return (
    a.tabId === b.tabId &&
    stripHash(a.pageUrl) === stripHash(b.pageUrl) &&
    stripHash(a.frameUrl) === stripHash(b.frameUrl) &&
    a.backendNodeId === b.backendNodeId &&
    group(a.kind) === group(b.kind)
  );
}

export type DecideResult =
  | { ok: false; reason: 'unknown' | 'expired' | 'wrong-tab' | 'mismatch' | 'not-allowed' }
  | { ok: true; decision: AuthDecision; request: AuthRequest };

export type RequestInput = {
  sourceUrl: string;
  target: AuthTarget;
  targetLabel?: string;
  summary?: string;
};

export function createSensitiveAuth(
  options: {
    now?: () => number;
    random?: () => string;
    onChange?: (event: { type: 'cleared'; tabId: number; reason: string }) => void;
  } = {},
) {
  const now = options.now ?? Date.now;
  const random = options.random ?? (() => crypto.randomUUID());
  const pending = new Map<string, AuthRequest>();
  let grants: OnceGrant[] = [];
  const audit: AuditEntry[] = [];
  let listener = options.onChange;
  // Callers waiting for the owner's answer to a request.
  // 'navigated': the page changed before an answer (the owner may have done the step).
  type Outcome = AuthDecision | 'expired' | 'invalidated' | 'navigated' | 'refused';
  const waiters = new Map<string, (outcome: Outcome) => void>();
  const settle = (id: string, outcome: Outcome) => {
    const resolve = waiters.get(id);
    waiters.delete(id);
    resolve?.(outcome);
  };

  const log = (entry: Omit<AuditEntry, 'at'>) => {
    // Scope only: the type cannot carry a value, and callers never pass one.
    audit.push({ at: now(), ...entry });
    if (audit.length > MAX_AUDIT) audit.splice(0, audit.length - MAX_AUDIT);
  };
  const sweep = () => {
    const t = now();
    for (const [id, request] of pending)
      if (request.expiresAt <= t) {
        pending.delete(id);
        settle(id, 'expired');
        log({
          action: 'invalidate',
          origin: request.targetOrigin,
          kind: request.target.kind,
          reason: 'timeout',
        });
        listener?.({ type: 'cleared', tabId: request.target.tabId, reason: 'timeout' });
      }
    grants = grants.filter((grant) => grant.expiresAt > t);
  };

  function decideRequest(request: AuthRequest, decision: AuthDecision): DecideResult {
    const base = { origin: request.targetOrigin, kind: request.target.kind };
    if (decision === 'deny') {
      log({ action: 'deny', ...base });
      return { ok: true, decision, request };
    }
    if (request.mismatch && decision === 'site') {
      // Anti-phishing: a cross-site target never gets a site-wide grant from the card.
      log({ action: 'blocked', ...base, reason: 'site-mismatch' });
      return { ok: false, reason: 'mismatch' };
    }
    if (decision === 'site' && request.target.kind === 'irreversible') {
      log({ action: 'blocked', ...base, reason: 'site-scope-not-allowed' });
      return { ok: false, reason: 'not-allowed' };
    }
    if (decision === 'once') {
      grants = grants.filter((grant) => !sameTarget(grant.target, request.target));
      grants.push({
        requestId: request.id,
        origin: request.targetOrigin,
        target: request.target,
        expiresAt: now() + ONCE_GRANT_TTL_MS,
      });
      log({ action: 'allow-once', ...base });
    } else log({ action: 'allow-site', ...base });
    return { ok: true, decision, request };
  }

  return {
    /** Open a confirmation request; replaces any earlier request for the tab. */
    request(input: RequestInput): AuthRequest | null {
      sweep();
      const sourceOrigin = originOf(input.sourceUrl);
      const targetOrigin = originOf(input.target.frameUrl);
      if (!targetOrigin || !originOf(input.target.pageUrl)) return null;
      for (const [id, old] of pending)
        if (old.target.tabId === input.target.tabId) {
          pending.delete(id);
          settle(id, 'invalidated');
        }
      const mismatch = !sourceOrigin || sourceOrigin !== targetOrigin;
      const t = now();
      const request: AuthRequest = {
        id: random(),
        nonce: random(),
        sourceOrigin,
        targetOrigin,
        target: { ...input.target },
        targetLabel: (input.targetLabel ?? '').slice(0, 80),
        summary: (input.summary ?? '').slice(0, 120),
        mismatch,
        createdAt: t,
        expiresAt: t + REQUEST_TIMEOUT_MS,
      };
      pending.set(request.id, request);
      log({
        action: mismatch ? 'blocked' : 'request',
        origin: targetOrigin,
        kind: request.target.kind,
        ...(mismatch ? { reason: 'site-mismatch' } : {}),
      });
      return request;
    },

    pending(id: string) {
      sweep();
      return pending.get(id);
    },

    /**
     * Apply the owner's choice from the bar. `site` is accepted for OTP/password
     * only; the caller then creates the revocable, expiring site credential rule.
     */
    decide(id: string, nonce: string, decision: AuthDecision, tabId: number): DecideResult {
      sweep();
      const request = pending.get(id);
      if (!request || request.nonce !== nonce) return { ok: false, reason: 'unknown' };
      if (request.target.tabId !== tabId) return { ok: false, reason: 'wrong-tab' };
      pending.delete(id);
      const result = decideRequest(request, decision);
      settle(id, result.ok ? result.decision : 'refused');
      return result;
    },

    /** The pending request for a bar message, only if id, token and tab all match. */
    verify(id: string, nonce: string, tabId: number): AuthRequest | undefined {
      sweep();
      const request = pending.get(id);
      return request && request.nonce === nonce && request.target.tabId === tabId
        ? request
        : undefined;
    },

    /**
     * The owner answered in the sidebar instead: settle the pending
     * OTP/password request for that origin with one outcome and drop its card.
     * Returns whether a request was settled. `site` creates no element grant; the
     * caller stored the sidebar's credential rule.
     */
    settleFromSidebar(origin: string, decision: 'site' | 'deny'): boolean {
      sweep();
      for (const [id, request] of pending) {
        if (request.targetOrigin !== origin || request.target.kind === 'irreversible') continue;
        pending.delete(id);
        log({
          action: decision === 'site' ? 'allow-site' : 'deny',
          origin,
          kind: request.target.kind,
          reason: 'sidebar',
        });
        settle(id, decision);
        listener?.({ type: 'cleared', tabId: request.target.tabId, reason: 'sidebar' });
        return true;
      }
      return false;
    },

    /** Drop live one-time grants for an origin (a later denial wins). */
    revokeOrigin(origin: string): boolean {
      const kept = grants.filter((grant) => grant.origin !== origin);
      const dropped = grants.length - kept.length;
      for (const grant of grants)
        if (grant.origin === origin)
          log({ action: 'invalidate', origin, kind: grant.target.kind, reason: 'denied-later' });
      grants = kept;
      return dropped > 0;
    },

    /** The card left the page before an answer: settle as page-changed, grant nothing. */
    cardGone(id: string, nonce: string, tabId: number): boolean {
      const request = this.verify(id, nonce, tabId);
      if (!request) return false;
      pending.delete(id);
      log({
        action: 'invalidate',
        origin: request.targetOrigin,
        kind: request.target.kind,
        reason: 'card-gone',
      });
      settle(id, 'navigated');
      return true;
    },

    /** Resolves with the owner's answer, or why there is none. */
    wait(id: string): Promise<Outcome> {
      if (!pending.has(id)) return Promise.resolve('invalidated');
      return new Promise((resolve) => {
        settle(id, 'invalidated');
        waiters.set(id, resolve);
      });
    },

    /** Whether an owner decision is pending on the tab (Agent input must pause). */
    hasPending(tabId: number) {
      sweep();
      for (const request of pending.values()) if (request.target.tabId === tabId) return true;
      return false;
    },

    /** Drop everything, for example when the task that asked has ended. */
    invalidateAll(reason: string) {
      const tabs = new Set([
        ...[...pending.values()].map((r) => r.target.tabId),
        ...grants.map((g) => g.target.tabId),
      ]);
      for (const tabId of tabs) this.invalidateTab(tabId, reason);
    },

    /** Whether a live one-time grant covers exactly this action. Does not consume. */
    allowedOnce(target: AuthTarget): boolean {
      sweep();
      return grants.some((grant) => sameTarget(grant.target, target));
    },

    /** Consume the one-time grant for this action after it was performed. */
    consume(target: AuthTarget): boolean {
      sweep();
      const index = grants.findIndex((grant) => sameTarget(grant.target, target));
      if (index < 0) return false;
      const [grant] = grants.splice(index, 1);
      log({ action: 'consume', origin: grant!.origin, kind: target.kind });
      return true;
    },

    /** Drop every request and grant of a tab (navigation, deny, target change, close). */
    invalidateTab(tabId: number, reason: string) {
      let changed = false;
      for (const [id, request] of pending)
        if (request.target.tabId === tabId) {
          pending.delete(id);
          settle(id, reason === 'navigation' ? 'navigated' : 'invalidated');
          changed = true;
          log({
            action: 'invalidate',
            origin: request.targetOrigin,
            kind: request.target.kind,
            reason,
          });
        }
      const kept = grants.filter((grant) => grant.target.tabId !== tabId);
      for (const grant of grants)
        if (grant.target.tabId === tabId)
          log({ action: 'invalidate', origin: grant.origin, kind: grant.target.kind, reason });
      changed ||= kept.length !== grants.length;
      grants = kept;
      if (changed) listener?.({ type: 'cleared', tabId, reason });
      return changed;
    },

    /** Whether the tab currently holds a one-time grant of the target's kind group. */
    hasGrantFor(tabId: number, kind: SensitiveKind) {
      sweep();
      return grants.some((g) => g.target.tabId === tabId && group(g.target.kind) === group(kind));
    },

    sweep,
    audit: () => audit.slice(),
    /** Called when a tab's pending request or grants are dropped (bar must go). */
    setListener(fn: typeof options.onChange) {
      listener = fn;
    },
  };
}

export type SensitiveAuth = ReturnType<typeof createSensitiveAuth>;

/** The background's single instance, shared by page actions and the bar handler. */
export const sensitiveAuth: SensitiveAuth = createSensitiveAuth();

// Irreversible clicks (#79): agreement checkboxes, registration, orders, payment.
// Deliberately narrow; generic "Submit"/"OK"/"Next" buttons are not included.
const IRREVERSIBLE =
  /\b(?:register|sign\s*up|create\s+(?:an\s+)?account|place\s+(?:your\s+)?order|submit\s+order|confirm\s+(?:order|purchase|payment)|complete\s+(?:order|purchase)|pay\s+now|buy\s+now|i\s+agree|accept\s+(?:the\s+)?terms|agree\s+(?:to|and))\b|注册|提交订单|确认订单|立即支付|确认支付|去支付|立即购买|下单|我已阅读并同意|同意(?:并|协议|条款)/i;

export type ClickState = {
  tag?: string;
  role?: string | null;
  text?: string;
  ariaLabel?: string;
  title?: string;
  value?: string;
  label?: string;
  inputType?: string;
};

/** Value-free label for an irreversible target, or null when the click is ordinary. */
export function irreversibleLabel(state: ClickState | null | undefined): string | null {
  if (!state) return null;
  const tag = state.tag ?? '';
  const type = (state.inputType ?? '').toLowerCase();
  const checkbox = type === 'checkbox' || state.role === 'checkbox';
  const button =
    tag === 'button' ||
    tag === 'a' ||
    state.role === 'button' ||
    state.role === 'link' ||
    (tag === 'input' && /^(?:submit|button|image)$/.test(type));
  if (!checkbox && !button) return null;
  const text = [
    state.ariaLabel,
    state.label,
    button && tag === 'input' ? state.value : undefined,
    state.text,
    state.title,
  ]
    .filter((part): part is string => typeof part === 'string' && !!part.trim())
    .map((part) => part.replace(/\s+/g, ' ').trim())[0];
  if (!text || text.length > 200) return null;
  if (checkbox && !/agree|terms|同意|协议|条款/i.test(text)) return null;
  return IRREVERSIBLE.test(text) || checkbox ? text.slice(0, 80) : null;
}
