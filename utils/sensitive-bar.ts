// The in-page sensitive-auth confirmation card (#79).
//
// `renderSensitiveBar` is injected with chrome.scripting into the top frame's
// ISOLATED world: page scripts cannot read its variables (the nonce) or reach into
// its closed shadow root, and button handlers accept trusted user events only.
// The function must stay self-contained: it is serialized for injection.
import type { AuthRequest } from './sensitive-auth';
import { SITE_GRANT_MINUTES } from './sensitive-auth';
import { translate, type Locale, type TranslationKey } from './i18n';

export const SENSITIVE_BAR_MESSAGE = 'zylos-sensitive-auth-decision';

export type BarSpec = {
  id: string;
  nonce: string;
  messageType: string;
  mode: 'credential' | 'irreversible' | 'mismatch';
  expiresAt: number;
  /** Target element rect in top-document coordinates; absent → bottom-right corner. */
  anchor?: { x: number; y: number; width: number; height: number };
  text: {
    question: string;
    details: string;
    close: string;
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
    'all:initial;position:fixed;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const danger = spec.mode === 'mismatch';
  const accent = danger ? '#dc2626' : spec.mode === 'irreversible' ? '#d97706' : '#2563eb';
  const style = document.createElement('style');
  style.textContent = `
    .card{position:fixed;box-sizing:border-box;max-width:320px;width:max-content;min-width:220px;
      font:12.5px/1.4 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif;color:#111827;
      background:${danger ? '#fef2f2' : '#fff'};border:1px solid ${danger ? '#fecaca' : '#e5e7eb'};
      border-left:3px solid ${accent};border-radius:8px;padding:8px 10px;
      box-shadow:0 4px 14px rgba(0,0,0,.12);pointer-events:auto}
    .q{display:flex;gap:6px;align-items:flex-start;font-weight:600;color:${danger ? '#b91c1c' : '#111827'}}
    .icon{flex:none;width:16px;height:16px;border-radius:50%;background:${accent};color:#fff;
      font-size:11px;line-height:16px;text-align:center;font-weight:700}
    .row{display:flex;gap:6px;align-items:center;margin-top:7px;flex-wrap:wrap}
    button{font:inherit;font-size:12px;border-radius:5px;padding:3px 9px;cursor:pointer;
      border:1px solid #d1d5db;background:#fff;color:#111827}
    button.primary{background:${accent};border-color:${accent};color:#fff}
    button.text{border:none;background:none;color:#6b7280;padding:3px 4px}
    button.more{margin-left:auto}
    .details{margin-top:7px;padding-top:6px;border-top:1px solid #f3f4f6;color:#374151}
    dl{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:0}
    dt{color:#6b7280}dd{margin:0;word-break:break-all}dd.bad{color:#dc2626;font-weight:600}
    .hint{margin-top:4px;color:#6b7280;font-size:11.5px}
    .hl{position:fixed;pointer-events:none;border:2px solid ${accent};border-radius:4px;
      box-shadow:0 0 0 3px ${accent}33;box-sizing:border-box}
  `;
  const el = (tag: string, cls = '', text = '') => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  const card = el('div', 'card');
  card.setAttribute('role', 'alertdialog');
  const q = el('div', 'q');
  q.append(el('span', 'icon', danger ? '!' : spec.mode === 'irreversible' ? '!' : 'Z'));
  q.append(el('span', '', spec.text.question));
  const row = el('div', 'row');
  const details = el('div', 'details');
  details.hidden = true;
  const list = el('dl');
  const rows: [string, string, boolean][] = [
    [spec.text.source, spec.values.source, false],
    [spec.text.target, spec.values.target, danger],
    [spec.text.input, spec.values.input, false],
    [spec.text.content, spec.values.content, false],
  ];
  for (const [label, value, bad] of rows) {
    list.append(el('dt', '', label), el('dd', bad ? 'bad' : '', value));
  }
  details.append(list, el('div', 'hint', spec.text.hint));
  const highlight = el('div', 'hl');
  highlight.hidden = true;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  const done = () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    removeEventListener('scroll', schedule, true);
    removeEventListener('resize', schedule);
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
  const button = (label: string, cls: string, onClick: (event: Event) => void) => {
    const b = el('button', cls, label) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', onClick);
    row.append(b);
    return b;
  };
  if (spec.mode !== 'mismatch') button(spec.text.once, 'primary', choose('once'));
  if (spec.mode === 'credential') button(spec.text.site, '', choose('site'));
  button(spec.mode === 'mismatch' ? spec.text.close : spec.text.deny, 'text', choose('deny'));
  const more = button(`${spec.text.details} ▾`, 'text more', (event) => {
    if (!event.isTrusted) return;
    details.hidden = !details.hidden;
    more.textContent = `${spec.text.details} ${details.hidden ? '▾' : '▴'}`;
    schedule();
  });
  card.append(q, row, details);
  root.append(style, highlight, card);
  (document.body || document.documentElement).append(host);

  // Anchor: track the live element at the anchor point when it is still there.
  const a = spec.anchor;
  let tracked: Element | null = null;
  if (a) {
    const cx = a.x + a.width / 2 - scrollX;
    const cy = a.y + a.height / 2 - scrollY;
    const hit =
      cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight
        ? document.elementFromPoint(cx, cy)
        : null;
    const r = hit?.getBoundingClientRect();
    if (
      hit &&
      hit !== host &&
      r &&
      Math.abs(r.width - a.width) < 4 &&
      Math.abs(r.height - a.height) < 4
    )
      tracked = hit;
  }
  const targetRect = () => {
    if (tracked?.isConnected) return tracked.getBoundingClientRect();
    return a ? new DOMRect(a.x - scrollX, a.y - scrollY, a.width, a.height) : null;
  };
  const place = () => {
    const gap = 8;
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    const r = targetRect();
    const visible =
      !!r && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    let left: number;
    let top: number;
    if (r && visible) {
      left = Math.min(Math.max(r.left, gap), innerWidth - w - gap);
      top = r.bottom + gap;
      if (top + h > innerHeight - gap) top = r.top - gap - h; // flip above
      top = Math.min(Math.max(top, gap), innerHeight - h - gap); // clamp
      highlight.hidden = false;
      Object.assign(highlight.style, {
        left: `${r.left - 3}px`,
        top: `${r.top - 3}px`,
        width: `${r.width + 6}px`,
        height: `${r.height + 6}px`,
      });
    } else {
      left = innerWidth - w - 16;
      top = innerHeight - h - 16;
      highlight.hidden = true;
    }
    card.style.left = `${Math.max(gap, left)}px`;
    card.style.top = `${Math.max(gap, top)}px`;
  };
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(place);
  }
  place();
  addEventListener('scroll', schedule, { capture: true, passive: true });
  addEventListener('resize', schedule, { passive: true });
  // Timeout: the card disappears; the background expires the request on its own.
  timer = setTimeout(done, Math.max(0, spec.expiresAt - Date.now()));
  return true;
}

export function removeSensitiveBar() {
  document.getElementById('zylos-sensitive-auth-bar')?.remove();
  return true;
}

const KIND_CONTENT: Record<'otp' | 'password', TranslationKey> = {
  otp: 'sensitiveBarContentOtp',
  password: 'sensitiveBarContentPassword',
};

/** Localized, value-free card description of a request. */
export function barSpec(request: AuthRequest, locale: Locale, anchor?: BarSpec['anchor']): BarSpec {
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const kind = request.target.kind;
  const mode = request.mismatch
    ? 'mismatch'
    : kind === 'irreversible'
      ? 'irreversible'
      : 'credential';
  const minutes = Math.max(1, Math.round((request.expiresAt - request.createdAt) / 60_000));
  const label = request.summary || request.targetLabel;
  let host = request.targetOrigin;
  try {
    host = new URL(request.targetOrigin).host;
  } catch {
    /* keep origin */
  }
  return {
    id: request.id,
    nonce: request.nonce,
    messageType: SENSITIVE_BAR_MESSAGE,
    mode,
    expiresAt: request.expiresAt,
    ...(anchor ? { anchor } : {}),
    text: {
      question:
        mode === 'mismatch'
          ? t('sensitiveCardMismatch', { host })
          : kind === 'irreversible'
            ? t('sensitiveCardAskClick', { label })
            : kind === 'otp'
              ? t('sensitiveCardAskOtp')
              : t('sensitiveCardAskPassword'),
      details: t('sensitiveCardDetails'),
      close: t('sensitiveCardClose'),
      source: t('sensitiveBarSource'),
      target: t('sensitiveBarTarget'),
      input: t('sensitiveBarInput'),
      content: t('sensitiveBarContent'),
      hint:
        mode === 'mismatch'
          ? t('sensitiveBarHintMismatch')
          : t('sensitiveBarHint', { minutes, siteMinutes: SITE_GRANT_MINUTES }),
      once: t('sensitiveBarAllowOnce'),
      site: t('sensitiveBarAllowSite'),
      deny: t('sensitiveBarDeny'),
    },
    values: {
      source: request.sourceOrigin || '-',
      target: request.targetOrigin,
      input: request.targetLabel || (kind === 'irreversible' ? label : t(KIND_CONTENT[kind])),
      content:
        kind === 'irreversible'
          ? t('sensitiveBarContentClickLabel', { label })
          : t(KIND_CONTENT[kind]),
    },
  };
}

/** Show the card in the tab's top frame. False means it could not render: stay blocked. */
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
