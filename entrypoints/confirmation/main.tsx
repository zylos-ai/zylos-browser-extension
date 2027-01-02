import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BarSpec } from '../../utils/sensitive-bar';
import './style.css';

type Request = { tabId: number; spec: BarSpec; locale: 'en' | 'zh-CN' };
type Decision = 'once' | 'site' | 'deny';
const copy = {
  en: {
    brand: 'Browser confirmation',
    close: 'Close confirmation',
    eyebrow: 'YOUR APPROVAL NEEDED',
    title: 'Allow this input?',
    mismatchTitle: 'This input is on another site',
    intro: 'Zylos is waiting for your permission to enter sensitive information.',
    mismatchIntro:
      'The target field is embedded from a different website than the current page. Check both addresses before allowing this input.',
    destination: 'Destination',
    source: 'Current page',
    kind: 'Information type',
    once: 'Allow once',
    onceScope: 'Only this input. Future requests will ask again.',
    mismatchScope: 'Allow this input on the embedded website for this request only.',
    deny: 'Deny',
    optional: 'More permission options',
    siteTitle: 'Allow this site for 60 minutes',
    siteBody:
      'For 60 minutes, Zylos can enter passwords, keys, and codes on this website without asking each time. You can revoke this in the sidebar.',
    siteCheck:
      'I allow passwords, keys, and one-time codes on this exact origin for 60 minutes during interactive site access.',
    siteConfirm: 'Confirm 60-minute access',
    details: 'Request details',
    dismiss: 'Closing keeps this request pending. Reopen it from the Zylos toolbar icon.',
    expires: 'Time left',
    loading: 'Checking for a request…',
    emptyTitle: 'Nothing to approve',
    emptyBody: 'There is no pending request in the active task tab. You can close this panel.',
    expiredTitle: 'This request has ended',
    expiredBody: 'The request expired or is no longer available. No permission was added here.',
    allowedTitle: 'Permission sent',
    allowedBody: 'Your choice was sent to Zylos. You can close this panel.',
    deniedTitle: 'Request denied',
    deniedBody: 'This input was not allowed. You can close this panel.',
    failedTitle: 'Permission could not be saved',
    failedBody:
      'Nothing was allowed. Check the Zylos sidebar and start a new request to try again.',
    saving: 'Sending…',
    error: 'Your choice could not be sent. Please try again.',
    loadError: 'The request could not be loaded. Please try again.',
    retry: 'Try again',
    closeWindow: 'Close panel',
  },
  'zh-CN': {
    brand: '浏览器确认',
    close: '收起确认面板',
    eyebrow: '需要你的确认',
    title: '允许填写这项信息吗？',
    mismatchTitle: '填写位置属于另一个网站',
    intro: 'Zylos 正在等待你的许可，以填写敏感信息。',
    mismatchIntro:
      '目标输入框由另一个网站嵌入，与当前网页不属于同一网站。允许填写前，请核对以下两个地址。',
    destination: '填写到',
    source: '当前网页',
    kind: '信息类型',
    once: '仅允许本次',
    onceScope: '仅限这一次填写。之后的请求仍需确认。',
    mismatchScope: '仅允许本次向嵌入的另一网站填写信息。',
    deny: '拒绝',
    optional: '更多授权选项',
    siteTitle: '允许此网站 60 分钟',
    siteBody:
      '接下来的 60 分钟内，允许 Zylos 在此网站填写密码、密钥和验证码，不再逐次询问。你可随时在侧栏撤销。',
    siteCheck: '我允许交互式网站访问在 60 分钟内向此确切来源填写密码、密钥和一次性验证码。',
    siteConfirm: '确认授权 60 分钟',
    details: '查看请求详情',
    dismiss: '收起面板后，请求仍会等待确认。点击工具栏中的 Zylos 图标即可重新打开。',
    expires: '剩余时间',
    loading: '正在检查待确认请求…',
    emptyTitle: '暂无待确认请求',
    emptyBody: '当前任务标签页没有待确认请求，可以收起面板。',
    expiredTitle: '此请求已结束',
    expiredBody: '请求已过期或已失效。此窗口未新增任何授权。',
    allowedTitle: '已发送许可',
    allowedBody: '你的选择已发送给 Zylos，可以收起面板。',
    deniedTitle: '已拒绝请求',
    deniedBody: '此次填写未获许可，可以收起面板。',
    failedTitle: '未能保存授权',
    failedBody: '此次操作未获许可。请查看 Zylos 侧边栏，并发起新的请求后重试。',
    saving: '正在发送…',
    error: '未能发送你的选择，请重试。',
    loadError: '未能加载请求，请重试。',
    retry: '重试',
    closeWindow: '收起面板',
  },
} as const;

function hostOf(value: string) {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function Shield({ warning = false }: { warning?: boolean }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3 4.5 6v5c0 4.6 3.1 8 7.5 10 4.4-2 7.5-5.4 7.5-10V6L12 3Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      {warning ? (
        <path d="M12 8v5m0 3v.1" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      ) : (
        <path
          d="m8.5 12 2.3 2.3 4.7-4.8"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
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
  const [siteChecked, setSiteChecked] = useState(false);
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
      setRequest(value);
      if (value) {
        setLocale(value.locale);
        setEnded(null);
      }
      setLoadError(false);
      setSiteChecked(false);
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
    if (decision === 'site' && (request.spec.mode === 'mismatch' || !siteChecked)) return;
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
      <header className="brand-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            Z
          </span>
          <div>
            <strong>Zylos</strong>
            <span>{t.brand}</span>
          </div>
        </div>
        <button
          className="icon-button"
          aria-label={t.close}
          title={t.close}
          onClick={() => window.close()}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <path
              d="m5 5 8 8M13 5l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      <main>
        {loading ? (
          <div className="empty-state" role="status">
            <span className="status-icon">
              <Shield />
            </span>
            <p>{t.loading}</p>
          </div>
        ) : loadError ? (
          <div className="empty-state" role="alert">
            <span className="status-icon">
              <Shield warning />
            </span>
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
          <div className="empty-state" role="status">
            <span className="status-icon">
              <Shield />
            </span>
            <h1>{terminalTitle}</h1>
            <p>{terminalBody}</p>
            <button className="button secondary" onClick={() => window.close()}>
              {t.closeWindow}
            </button>
          </div>
        ) : (
          spec && (
            <>
              <section
                className={`request-intro ${mismatch ? 'is-warning' : ''}`}
                aria-labelledby="request-heading"
              >
                <div className="intro-top">
                  <span className="status-icon">
                    <Shield warning={mismatch} />
                  </span>
                  <span className="eyebrow">{t.eyebrow}</span>
                </div>
                <h1 id="request-heading">{mismatch ? t.mismatchTitle : t.title}</h1>
                <p>{mismatch ? t.mismatchIntro : t.intro}</p>
              </section>
              <section
                className={`destination-card ${mismatch ? 'is-warning' : ''}`}
                aria-label={t.destination}
              >
                <span className="field-label">{t.destination}</span>
                <strong className="host" dir="auto">
                  {hostOf(spec.values.target)}
                </strong>
                <div className="source-line">
                  <span>{t.source}</span>
                  <span dir="auto">{hostOf(spec.values.source)}</span>
                </div>
                <div className="kind-line">
                  <span className="field-label">{t.kind}</span>
                  <span className="kind-badge">{spec.values.content}</span>
                </div>
              </section>
              <section className="decision-section" aria-label={spec.text.question}>
                <div className="action-row">
                  <button
                    className="button secondary deny"
                    disabled={!!busy}
                    onClick={() => void decide('deny')}
                  >
                    {busy === 'deny' ? t.saving : t.deny}
                  </button>
                  <button
                    className={`button primary ${mismatch ? 'warning-button' : ''}`}
                    disabled={!!busy}
                    aria-describedby="once-scope"
                    onClick={() => void decide('once')}
                  >
                    {busy === 'once' ? t.saving : mismatch ? spec.text.once : t.once}
                  </button>
                </div>
                <p id="once-scope" className="scope-note">
                  {mismatch ? t.mismatchScope : t.onceScope}
                </p>
                {error && (
                  <p className="error-message" role="alert">
                    {t.error}
                  </p>
                )}
              </section>
              {!mismatch && (
                <details
                  className="disclosure permission-options"
                  onToggle={(event) => {
                    if (!event.currentTarget.open) setSiteChecked(false);
                  }}
                >
                  <summary>
                    {t.optional}
                    <span className="chevron" aria-hidden="true" />
                  </summary>
                  <div className="disclosure-content">
                    <h2>{t.siteTitle}</h2>
                    <p className="grant-origin" dir="auto">
                      {spec.values.target}
                    </p>
                    <p>{t.siteBody}</p>
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={siteChecked}
                        disabled={!!busy}
                        onChange={(event) => setSiteChecked(event.target.checked)}
                      />
                      <span>{t.siteCheck}</span>
                    </label>
                    <button
                      className="button secondary site-confirm"
                      disabled={!siteChecked || !!busy}
                      onClick={() => void decide('site')}
                    >
                      {busy === 'site' ? t.saving : t.siteConfirm}
                    </button>
                  </div>
                </details>
              )}
              <details className="disclosure request-details">
                <summary>
                  {t.details}
                  <span className="chevron" aria-hidden="true" />
                </summary>
                <div className="disclosure-content">
                  <dl>
                    {(
                      [
                        [t.source, spec.values.source],
                        [spec.text.target, spec.values.target],
                        [spec.text.input, spec.values.input],
                        [spec.text.content, spec.values.content],
                      ] as const
                    ).map(([label, value], index) => (
                      <div key={index}>
                        <dt>{label}</dt>
                        <dd dir="auto">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              </details>
              <footer className="request-footer">
                <div className={`countdown ${remaining <= 30 ? 'is-urgent' : ''}`}>
                  <span className="timer-dot" aria-hidden="true" />
                  <span>{t.expires}</span>
                  <time>
                    {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}
                  </time>
                </div>
                <p>{t.dismiss}</p>
              </footer>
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
