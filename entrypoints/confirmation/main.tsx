import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  SITE_GRANT_DURATIONS,
  SITE_GRANT_MINUTES,
  type SiteGrantDuration,
} from '../../utils/sensitive-auth';
import type { BarSpec } from '../../utils/sensitive-bar';
import './style.css';

type Request = { tabId: number; spec: BarSpec; locale: 'en' | 'zh-CN' };
type Decision = 'once' | 'site' | 'deny';
const copy = {
  en: {
    close: 'Close confirmation',
    pending: 'Approval needed',
    title: 'Confirm this input',
    intro: (kind: string) => `Agent requests permission to enter ${kind}.`,
    mismatch: 'The target field is embedded from a different website. Check both addresses.',
    source: 'Current page',
    target: 'Target website',
    scope: 'Scope',
    scopeBody:
      'Once applies to this field. Choose a duration, then allow this site. Revoke access in the sidebar.',
    mismatchScope: 'This input only. No site-wide permission.',
    once: 'Allow once',
    anyway: 'Allow once anyway',
    site: 'Allow site',
    duration: 'Site permission duration',
    durations: ['60 min', '1 day', '7 days', '30 days', 'Until revoked'],
    deny: 'Deny',
    loading: 'Checking for a request…',
    emptyTitle: 'Nothing to approve',
    emptyBody: 'No pending request in the active task tab.',
    expiredTitle: 'This request has ended',
    expiredBody: 'The request expired or is no longer available.',
    allowedTitle: 'Permission sent',
    allowedBody: 'Your choice was sent to Zylos.',
    deniedTitle: 'Request denied',
    deniedBody: 'This input was not allowed.',
    failedTitle: 'Permission could not be saved',
    failedBody: 'Nothing was allowed. Check the Zylos sidebar and start a new request.',
    saving: 'Sending…',
    error: 'Your choice could not be sent. Please try again.',
    loadError: 'The request could not be loaded.',
    retry: 'Try again',
    closeWindow: 'Close',
  },
  'zh-CN': {
    close: '收起确认面板',
    pending: '需要填写许可',
    title: '确认本次填写权限',
    intro: (kind: string) => `Agent 请求填写${kind}。`,
    mismatch: '目标输入框由另一个网站嵌入，请核对两个地址。',
    source: '当前网页',
    target: '目标网站',
    scope: '授权范围',
    scopeBody: '一次授权仅用于本次填写；选择有效期后，点击允许此站。可在侧栏撤销。',
    mismatchScope: '仅限本次填写，不授予整站权限。',
    once: '允许一次',
    anyway: '仍允许一次',
    site: '允许此站',
    duration: '站点授权有效期',
    durations: ['60分钟', '1天', '7天', '30天', '长期（直到撤销）'],
    deny: '不允许',
    loading: '正在检查待确认请求…',
    emptyTitle: '暂无待确认请求',
    emptyBody: '当前任务标签页没有待确认请求。',
    expiredTitle: '此请求已结束',
    expiredBody: '请求已过期或已失效。',
    allowedTitle: '已发送许可',
    allowedBody: '你的选择已发送给 Zylos。',
    deniedTitle: '已拒绝请求',
    deniedBody: '此次填写未获许可。',
    failedTitle: '未能保存授权',
    failedBody: '此次操作未获许可。请查看 Zylos 侧边栏，并发起新的请求。',
    saving: '正在发送…',
    error: '未能发送你的选择，请重试。',
    loadError: '未能加载请求。',
    retry: '重试',
    closeWindow: '收起',
  },
} as const;

function hostOf(value: string) {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function ConfirmationPopup() {
  const [request, setRequest] = useState<Request | null>(null);
  const [locale, setLocale] = useState<'en' | 'zh-CN'>(() =>
    chrome.i18n.getUILanguage().startsWith('zh') ? 'zh-CN' : 'en',
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState<Decision | null>(null);
  const [ended, setEnded] = useState<'expired' | 'allowed' | 'denied' | 'failed' | null>(null);
  const [now, setNow] = useState(Date.now());
  const [duration, setDuration] = useState<SiteGrantDuration>(SITE_GRANT_MINUTES);
  const requestId = useRef<string | undefined>(undefined);
  const generation = useRef(0);
  const submitting = useRef(false);
  const t = copy[locale];

  const read = useCallback(async () => {
    const current = ++generation.current;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'sensitive-confirm-read' });
      if (current !== generation.current) return;
      if (!response?.ok) throw new Error('unavailable');
      const value: Request | null = response.value ?? null;
      if (requestId.current !== value?.spec.id) setDuration(SITE_GRANT_MINUTES);
      requestId.current = value?.spec.id;
      setRequest(value);
      if (value) {
        setLocale(value.locale);
        setEnded(null);
      }
      setLoadError(false);
      setError(false);
      setNow(Date.now());
    } catch {
      if (current === generation.current) setLoadError(true);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void read();
    const listener = (message: { type?: string }) => {
      if (message?.type === 'sensitive-confirm-refresh') void read();
    };
    chrome.runtime.onMessage.addListener(listener);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      ++generation.current;
      chrome.runtime.onMessage.removeListener(listener);
      window.clearInterval(timer);
    };
  }, [read]);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = locale === 'zh-CN' ? 'Zylos · 确认请求' : 'Zylos · Confirm request';
  }, [locale]);

  const remaining = request ? Math.max(0, Math.ceil((request.spec.expiresAt - now) / 1000)) : 0;
  const expired = !!request && remaining === 0;
  const spec = request?.spec;
  const mismatch = spec?.mode === 'mismatch';

  async function decide(decision: Decision) {
    if (!request || submitting.current || request.spec.expiresAt <= Date.now()) return;
    if (decision === 'site' && request.spec.mode === 'mismatch') return;
    submitting.current = true;
    setBusy(decision);
    setError(false);
    ++generation.current;
    try {
      const result = await chrome.runtime.sendMessage({
        type: 'zylos-sensitive-auth-decision',
        tabId: request.tabId,
        id: request.spec.id,
        nonce: request.spec.nonce,
        decision,
        ...(decision === 'site' ? { durationMinutes: duration } : {}),
      });
      if (result?.ok) {
        ++generation.current;
        setRequest(null);
        setEnded(decision === 'deny' ? 'denied' : 'allowed');
      } else if (result?.error === 'failed') {
        ++generation.current;
        setRequest(null);
        setEnded('failed');
      } else if (result?.error === 'stale' || result?.error === 'unavailable') {
        setRequest(null);
        setEnded('expired');
      } else setError(true);
    } catch {
      setError(true);
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }

  const terminalTitle =
    ended === 'allowed'
      ? t.allowedTitle
      : ended === 'denied'
        ? t.deniedTitle
        : ended === 'failed'
          ? t.failedTitle
          : ended === 'expired' || expired
            ? t.expiredTitle
            : t.emptyTitle;
  const terminalBody =
    ended === 'allowed'
      ? t.allowedBody
      : ended === 'denied'
        ? t.deniedBody
        : ended === 'failed'
          ? t.failedBody
          : ended === 'expired' || expired
            ? t.expiredBody
            : t.emptyBody;

  return (
    <div className="popup-shell">
      <header className="compact-header">
        <span className="header-host" dir="auto">
          {spec ? hostOf(spec.values.source) : 'Zylos'}
        </span>
        {request && !expired && <span className="pending-label">{t.pending}</span>}
        <button
          className="icon-button"
          aria-label={t.close}
          title={t.close}
          onClick={() => window.close()}
        >
          <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
            <path
              d="m5 5 8 8M13 5l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      <main className={`confirmation-card ${mismatch ? 'is-warning' : ''}`}>
        {loading ? (
          <p className="status-message" role="status">
            {t.loading}
          </p>
        ) : loadError ? (
          <div className="terminal" role="alert">
            <h1>{t.loadError}</h1>
            <button
              className="button secondary"
              onClick={() => {
                setLoading(true);
                void read();
              }}
            >
              {t.retry}
            </button>
          </div>
        ) : !request || expired ? (
          <div className="terminal" role="status">
            <h1>{terminalTitle}</h1>
            <p>{terminalBody}</p>
            <button className="button secondary" onClick={() => window.close()}>
              {t.closeWindow}
            </button>
          </div>
        ) : (
          spec && (
            <>
              <h1 id="request-heading">{t.title}</h1>
              <p className="request-description">{t.intro(spec.values.content)}</p>
              {mismatch && (
                <p className="mismatch-warning" role="note">
                  {t.mismatch}
                </p>
              )}
              <dl className="request-facts">
                <div>
                  <dt>{t.source}</dt>
                  <dd dir="auto">{spec.values.source}</dd>
                </div>
                <div>
                  <dt>{t.target}</dt>
                  <dd dir="auto">{spec.values.target}</dd>
                </div>
              </dl>
              <p className="scope-note" id="permission-scope">
                {mismatch ? t.mismatchScope : t.scopeBody}
              </p>
              {!mismatch && (
                <label className="duration-row">
                  <span>{t.duration}</span>
                  <select
                    aria-label={t.duration}
                    value={duration === null ? 'until-revoked' : String(duration)}
                    disabled={!!busy}
                    onChange={(event) => {
                      const index = SITE_GRANT_DURATIONS.findIndex(
                        (value) =>
                          (value === null ? 'until-revoked' : String(value)) === event.target.value,
                      );
                      const selected = SITE_GRANT_DURATIONS[index];
                      if (selected !== undefined) setDuration(selected);
                    }}
                  >
                    {SITE_GRANT_DURATIONS.map((value, index) => (
                      <option
                        key={String(value)}
                        value={value === null ? 'until-revoked' : String(value)}
                      >
                        {t.durations[index]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div
                className="action-row"
                role="group"
                aria-labelledby="request-heading"
                aria-describedby="permission-scope"
              >
                <button
                  className="button primary"
                  disabled={!!busy}
                  onClick={() => void decide('once')}
                >
                  {busy === 'once' ? t.saving : mismatch ? t.anyway : t.once}
                </button>
                {!mismatch && (
                  <button
                    className="button secondary site"
                    disabled={!!busy}
                    onClick={() => void decide('site')}
                  >
                    {busy === 'site' ? t.saving : t.site}
                  </button>
                )}
                <button
                  className="button secondary deny"
                  disabled={!!busy}
                  onClick={() => void decide('deny')}
                >
                  {busy === 'deny' ? t.saving : t.deny}
                </button>
              </div>
              {error && (
                <p className="error-message" role="alert">
                  {t.error}
                </p>
              )}
            </>
          )
        )}
      </main>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing confirmation root');
createRoot(root).render(<ConfirmationPopup />);
