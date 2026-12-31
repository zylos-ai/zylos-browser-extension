// The in-page sensitive-auth confirmation bar (#79).
//
// `renderSensitiveBar` is injected with chrome.scripting into the top frame's
// ISOLATED world: page scripts cannot read its variables (the nonce) or reach into
// its closed shadow root, and button handlers accept trusted user events only.
// The function must stay self-contained: it is serialized for injection.
import type { AuthRequest } from './sensitive-auth';
import { translate, type Locale, type TranslationKey } from './i18n';

export const SENSITIVE_BAR_MESSAGE = 'zylos-sensitive-auth-decision';

export type BarSpec = {
  id: string;
  nonce: string;
  messageType: string;
  mode: 'credential' | 'irreversible' | 'mismatch';
  expiresAt: number;
  text: {
    title: string;
    source: string;
    target: string;
    input: string;
    content: string;
    hint: string;
    once: string;
    site: string;
    deny: string;
  };
  values: { source: string; target: string; input: string; content: string };
};

export function renderSensitiveBar(spec: BarSpec) {
  const HOST_ID = 'zylos-sensitive-auth-bar';
  document.getElementById(HOST_ID)?.remove();
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'all:initial;position:fixed;left:0;right:0;top:0;z-index:2147483647;pointer-events:auto;';
  const root = host.attachShadow({ mode: 'closed' });
  const danger = spec.mode === 'mismatch';
  const accent = danger ? '#dc2626' : spec.mode === 'irreversible' ? '#d97706' : '#2563eb';
  const style = document.createElement('style');
  style.textContent = `
    .bar{font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#111827;
      background:${danger ? '#fef2f2' : '#ffffff'};border-bottom:3px solid ${accent};
      box-shadow:0 4px 16px rgba(0,0,0,.18);padding:10px 16px;display:flex;gap:16px;
      align-items:center;flex-wrap:wrap}
    .title{font-weight:700;color:${accent};min-width:200px}
    dl{display:grid;grid-template-columns:auto auto;gap:2px 10px;margin:0;flex:1;min-width:260px}
    dt{color:#6b7280}dd{margin:0;font-weight:600;word-break:break-all}
    dd.bad{color:#dc2626}
    .hint{flex-basis:100%;color:${danger ? '#b91c1c' : '#6b7280'};font-size:12px}
    .actions{display:flex;gap:8px}
    button{font:inherit;border-radius:6px;padding:6px 12px;cursor:pointer;border:1px solid #d1d5db;
      background:#fff;color:#111827}
    button.primary{background:${accent};border-color:${accent};color:#fff}
  `;
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'alertdialog');
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = spec.text.title;
  const list = document.createElement('dl');
  const rows: [string, string, boolean][] = [
    [spec.text.source, spec.values.source, false],
    [spec.text.target, spec.values.target, danger],
    [spec.text.input, spec.values.input, false],
    [spec.text.content, spec.values.content, false],
  ];
  for (const [label, value, bad] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    if (bad) dd.className = 'bad';
    list.append(dt, dd);
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  const done = () => {
    clearTimeout(timer);
    host.remove();
  };
  const choose = (decision: string) => (event: Event) => {
    // Only a real user gesture counts; pages cannot synthesize a trusted click.
    if (!event.isTrusted) return;
    done();
    try {
      void chrome.runtime
        .sendMessage({ type: spec.messageType, id: spec.id, nonce: spec.nonce, decision })
        .catch(() => {});
    } catch {
      /* Extension context gone: nothing was allowed. */
    }
  };
  const button = (label: string, decision: string, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (primary) b.className = 'primary';
    b.addEventListener('click', choose(decision));
    actions.append(b);
  };
  if (spec.mode === 'credential') {
    button(spec.text.once, 'once', true);
    button(spec.text.site, 'site');
  } else if (spec.mode === 'irreversible') button(spec.text.once, 'once', true);
  button(spec.text.deny, 'deny', spec.mode === 'mismatch');
  const hint = document.createElement('div');
  hint.className = 'hint';
  hint.textContent = spec.text.hint;
  bar.append(title, list, actions, hint);
  root.append(style, bar);
  (document.body || document.documentElement).append(host);
  // Timeout: the bar disappears; the background expires the request on its own.
  const timer = setTimeout(done, Math.max(0, spec.expiresAt - Date.now()));
  return true;
}

export function removeSensitiveBar() {
  document.getElementById('zylos-sensitive-auth-bar')?.remove();
  return true;
}

const KIND_CONTENT: Record<AuthRequest['target']['kind'], TranslationKey> = {
  otp: 'sensitiveBarContentOtp',
  password: 'sensitiveBarContentPassword',
  irreversible: 'sensitiveBarContentClick',
};

/** Localized, value-free bar description of a request. */
export function barSpec(request: AuthRequest, locale: Locale): BarSpec {
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const mode = request.mismatch
    ? 'mismatch'
    : request.target.kind === 'irreversible'
      ? 'irreversible'
      : 'credential';
  const minutes = Math.max(1, Math.round((request.expiresAt - request.createdAt) / 60_000));
  return {
    id: request.id,
    nonce: request.nonce,
    messageType: SENSITIVE_BAR_MESSAGE,
    mode,
    expiresAt: request.expiresAt,
    text: {
      title:
        mode === 'mismatch'
          ? t('sensitiveBarTitleMismatch')
          : mode === 'irreversible'
            ? t('sensitiveBarTitleClick')
            : t('sensitiveBarTitle'),
      source: t('sensitiveBarSource'),
      target: t('sensitiveBarTarget'),
      input: t('sensitiveBarInput'),
      content: t('sensitiveBarContent'),
      hint:
        mode === 'mismatch' ? t('sensitiveBarHintMismatch') : t('sensitiveBarHint', { minutes }),
      once: mode === 'irreversible' ? t('sensitiveBarConfirmClick') : t('sensitiveBarAllowOnce'),
      site: t('sensitiveBarAllowSite', { minutes: 60 }),
      deny: t('sensitiveBarDeny'),
    },
    values: {
      source: request.sourceOrigin || '-',
      target: request.targetOrigin,
      input: request.targetLabel || t(KIND_CONTENT[request.target.kind]),
      content:
        request.target.kind === 'irreversible'
          ? t('sensitiveBarContentClickLabel', { label: request.summary || request.targetLabel })
          : t(KIND_CONTENT[request.target.kind]),
    },
  };
}

/** Show the bar in the tab's top frame. False means it could not render: stay blocked. */
export async function showSensitiveBar(tabId: number, spec: BarSpec): Promise<boolean> {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: renderSensitiveBar,
      args: [spec],
    });
    return result?.result === true;
  } catch {
    return false;
  }
}

export async function hideSensitiveBar(tabId: number) {
  await chrome.scripting
    .executeScript({
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: removeSensitiveBar,
    })
    .catch(() => {});
}
