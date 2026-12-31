// The in-page sensitive-auth confirmation card (#79).
//
// `renderSensitiveBar` is injected with chrome.scripting into the top frame's
// ISOLATED world: page scripts cannot read its variables (the nonce) or reach into
// its closed shadow root; see renderSensitiveBar for what counts as an answer.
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
  // The host is remembered in this isolated world only; it carries no fixed id.
  const scope = globalThis as unknown as { __zylosSensitiveCard?: () => void };
  scope.__zylosSensitiveCard?.();
  const host = document.createElement('div');
  if (typeof host.showPopover !== 'function' || typeof IntersectionObserver !== 'function')
    return false; // Cannot prove visibility: fail closed.
  // Inline !important beats any page stylesheet; JS tampering is caught below.
  const HOST_STYLE =
    'all:initial!important;position:fixed!important;inset:0 auto auto 0!important;' +
    'width:0!important;height:0!important;margin:0!important;padding:0!important;' +
    'border:0!important;overflow:visible!important;display:block!important;' +
    'opacity:1!important;visibility:visible!important;filter:none!important;' +
    'transform:none!important;clip-path:none!important;mix-blend-mode:normal!important;' +
    'background:transparent!important;z-index:2147483647!important;';
  host.style.cssText = HOST_STYLE;
  host.popover = 'manual';
  // Not aria-hidden: screen readers reach it. The Agent may see it in a
  // snapshot, but the extension refuses all Agent input to the tab meanwhile.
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
    .q span:last-child{min-width:0;overflow-wrap:anywhere}
    dd{overflow-wrap:anywhere}
    .icon{flex:none;width:16px;height:16px;border-radius:50%;background:${accent};color:#fff;
      font-size:11px;line-height:16px;text-align:center;font-weight:700}
    .row{display:flex;gap:6px;align-items:center;margin-top:7px;flex-wrap:wrap}
    button{font:inherit;font-size:12px;border-radius:5px;padding:3px 9px;cursor:pointer;
      border:1px solid #d1d5db;background:#fff;color:#111827}
    button.primary{background:${accent};border-color:${accent};color:#fff}
    button.text{border:none;background:none;color:#6b7280;padding:3px 4px}
    button.danger{color:#b91c1c;text-decoration:underline}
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
  // Clickjacking defenses: a decision counts only if the card was
  // actually visible (IntersectionObserver v2: opacity, filters, transforms and
  // occlusion), has been on screen for ARM_MS, the host was not tampered with,
  // and the click landed on the card itself in the top layer.
  const ARM_MS = 600;
  let visibleSince = 0;
  let tampered = false;
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1] as IntersectionObserverEntry & {
        isVisible?: boolean;
      };
      const visible = entry?.isVisible === true;
      if (!visible) visibleSince = 0;
      else if (!visibleSince) visibleSince = performance.now();
    },
    { trackVisibility: true, delay: 100, threshold: [1] } as IntersectionObserverInit,
  );
  // A tampered or removed card cannot be answered: end the request at once
  // (a denial, the safe direction) instead of holding the task.
  const report = (decision: string) => {
    try {
      void chrome.runtime
        .sendMessage({ type: spec.messageType, id: spec.id, nonce: spec.nonce, decision })
        .catch(() => {});
    } catch {
      /* Extension context gone: nothing was allowed. */
    }
  };
  const mutations = new MutationObserver((records) => {
    const hit = records.some((r) => r.type === 'attributes') || !host.isConnected;
    if (tampered || !hit) return;
    tampered = true;
    // Read before done(): done() removes the host. An attribute change on a host
    // still in the page is tampering (a denial); a removed host is "gone".
    const decision = host.isConnected ? 'deny' : 'gone';
    done();
    report(decision);
  });
  // The card can also vanish without touching its parent: a dialog holding it
  // closes or is removed, or the page replaces body. End the request at once as
  // "gone" (the owner may have finished the step themselves).
  // The target field going away (a single-page login once the owner typed the
  // code) also ends it, when the card could find the field on the page.
  const gone = () =>
    !host.isConnected ||
    !host.matches(':popover-open') ||
    card.getClientRects().length === 0 ||
    (tracked !== null && !tracked.isConnected);
  const liveness = setInterval(() => {
    if (tampered || !gone()) return;
    tampered = true;
    done();
    report('gone');
  }, 500);
  // Clicks need a pointerdown on the same button after the card armed.
  let press: { button: Element; at: number } | null = null;
  const done = () => {
    clearTimeout(timer);
    clearInterval(liveness);
    cancelAnimationFrame(frame);
    removeEventListener('scroll', schedule, true);
    removeEventListener('resize', schedule);
    observer.disconnect();
    mutations.disconnect();
    if (scope.__zylosSensitiveCard === done) delete scope.__zylosSensitiveCard;
    host.remove();
  };
  scope.__zylosSensitiveCard = done;
  const armed = () => !!visibleSince && performance.now() - visibleSince >= ARM_MS;
  const accepted = (event: Event) => {
    // Pages cannot synthesize a trusted click; the Agent's input is paused by the
    // extension while this card is pending, so a trusted click is the user's.
    if (!event.isTrusted || tampered || !host.isConnected) return false;
    if (host.style.cssText !== hostStyle || !host.matches(':popover-open')) return false;
    const target = event.currentTarget as Element;
    if (!armed()) {
      // A click that arrives too early restarts the timer: a user already
      // clicking at this spot when the card appears cannot approve it.
      if (visibleSince) visibleSince = performance.now();
      return false;
    }
    // Keyboard activation (Enter/Space on the focused button) has no pointer.
    if ((event as MouseEvent).detail === 0 && !press) return root.activeElement === target;
    if (!press || press.button !== target || press.at < visibleSince + ARM_MS) return false;
    const { clientX: x, clientY: y } = event as MouseEvent;
    const r = card.getBoundingClientRect();
    if (!(x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return false;
    return document.elementFromPoint(x, y) === host;
  };
  const choose = (decision: string) => (event: Event) => {
    const ok = accepted(event);
    press = null;
    if (!ok) return;
    done();
    report(decision);
  };
  const button = (label: string, cls: string, onClick: (event: Event) => void) => {
    const b = el('button', cls, label) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('pointerdown', (event) => {
      press = event.isTrusted ? { button: b, at: performance.now() } : null;
    });
    b.addEventListener('click', onClick);
    row.append(b);
    return b;
  };
  if (spec.mode === 'mismatch') {
    // Blocked by default; an explicit, secondary one-time allow is the only way on.
    button(spec.text.deny, 'primary', choose('deny'));
    button(spec.text.once, 'text danger', choose('once'));
  } else {
    button(spec.text.once, 'primary', choose('once'));
    if (spec.mode === 'credential') button(spec.text.site, '', choose('site'));
    button(spec.text.deny, 'text', choose('deny'));
  }
  const more = button(`${spec.text.details} ▾`, 'text more', (event) => {
    if (!event.isTrusted) return;
    // Layout changes: restart the arm delay (the observer only reports changes,
    // so clearing it here would leave every button dead).
    if (visibleSince) visibleSince = performance.now();
    press = null;
    details.hidden = !details.hidden;
    more.textContent = `${spec.text.details} ${details.hidden ? '▾' : '▴'}`;
    schedule();
  });
  card.setAttribute('aria-label', spec.text.question);
  card.append(q, row, details);
  root.append(style, highlight, card);
  // A modal <dialog> makes everything outside it inert; live inside the topmost
  // one so the card stays clickable.
  const modal = [...document.querySelectorAll('dialog[open]')]
    .filter((d) => {
      try {
        return d.matches(':modal');
      } catch {
        return false;
      }
    })
    .pop();
  const parent = modal ?? document.body ?? document.documentElement;
  parent.append(host);
  host.showPopover();
  const hostStyle = host.style.cssText;
  observer.observe(card);
  mutations.observe(host, { attributes: true });
  mutations.observe(parent, { childList: true });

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
  (globalThis as unknown as { __zylosSensitiveCard?: () => void }).__zylosSensitiveCard?.();
  return true;
}

const KIND_CONTENT: Record<'otp' | 'password', TranslationKey> = {
  otp: 'sensitiveBarContentOtp',
  password: 'sensitiveBarContentPassword',
};

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return '';
  }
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
  // Shown in the question itself: the site name is the user's clue.
  const host = hostOf(request.targetOrigin) || request.targetOrigin;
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
          ? t('sensitiveCardMismatch', {
              host,
              source: hostOf(request.sourceOrigin) || '-',
              action:
                kind === 'irreversible'
                  ? t('sensitiveBarContentClickLabel', { label })
                  : kind === 'otp'
                    ? t('sensitiveActionOtp')
                    : t('sensitiveActionPassword'),
            })
          : kind === 'irreversible'
            ? t('sensitiveCardAskClick', { label, host })
            : kind === 'otp'
              ? t('sensitiveCardAskOtp', { host })
              : t('sensitiveCardAskPassword', { host }),
      details: t('sensitiveCardDetails'),
      source: t('sensitiveBarSource'),
      target: t('sensitiveBarTarget'),
      input: t('sensitiveBarInput'),
      content: t('sensitiveBarContent'),
      hint:
        mode === 'mismatch'
          ? t('sensitiveBarHintMismatch')
          : t('sensitiveBarHint', { minutes, siteMinutes: SITE_GRANT_MINUTES }),
      once: mode === 'mismatch' ? t('sensitiveCardAllowAnyway') : t('sensitiveBarAllowOnce'),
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
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: removeSensitiveBar,
    });
  } catch {
    /* Tab gone or no access: the card's own timeout removes it. */
  }
}
