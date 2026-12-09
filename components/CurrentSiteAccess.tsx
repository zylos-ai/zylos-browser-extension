import { useEffect, useState } from 'react';
import { z } from 'zod';
import {
  currentSiteTargetSchema,
  sameCurrentSite,
  type CurrentSiteTarget,
} from '../utils/current-site-access';
import type { RemoteRequest, RemoteState } from '../utils/remote';
import { siteModeSchema, type SiteMode } from '../utils/site-rules';
import { useI18n } from './LanguageProvider';
import './site-access.css';

const siteViewSchema = z.object({ target: currentSiteTargetSchema, mode: siteModeSchema });
const modeLabels = {
  interactive: 'siteAccessInteractive',
  'read-only': 'siteAccessReadOnly',
  denied: 'siteAccessBlocked',
} as const;
const minutesPerDay = 1440;
const durations = {
  '1': 'siteAccess1Day',
  '7': 'siteAccess7Days',
  '30': 'siteAccess30Days',
  permanent: 'siteAccessPermanent',
} as const;

export function CurrentSiteAccess({
  state,
  pending,
  onSave,
  onReturnToTask,
}: {
  state: RemoteState;
  pending: boolean;
  onSave: (request: RemoteRequest) => Promise<boolean>;
  onReturnToTask: () => void;
}) {
  const { t } = useI18n();
  const [site, setSite] = useState<z.infer<typeof siteViewSchema> | null>(null);
  const [editing, setEditing] = useState<CurrentSiteTarget | null>(null);
  const [mode, setMode] = useState<SiteMode>('read-only');
  const [duration, setDuration] = useState<keyof typeof durations>('1');
  const { configured, keyId, relayUrl, siteAccessRevision, connected, connecting } = state;

  useEffect(() => {
    let active = true;
    let version = 0;
    let windowId: number | undefined;
    async function refresh(invalidate = false) {
      const requestVersion = ++version;
      if (invalidate) {
        setSite(null);
        setEditing(null);
      }
      try {
        if (!configured) return;
        const win = await chrome.windows.getCurrent();
        if (!active || version !== requestVersion || win.id === undefined) return;
        windowId = win.id;
        const response = await chrome.runtime.sendMessage({
          type: 'remote-current-site',
          windowId,
        });
        const value = response?.ok && siteViewSchema.safeParse(response.value);
        if (!active || version !== requestVersion) return;
        const fresh = value && value.success ? value.data : null;
        setSite(fresh);
        setEditing((target) =>
          target && fresh && sameCurrentSite(target, fresh.target) ? target : null,
        );
      } catch {
        if (active && version === requestVersion) {
          setSite(null);
          setEditing(null);
        }
      }
    }
    const activated = (info: chrome.tabs.OnActivatedInfo) => {
      if (windowId === undefined || info.windowId === windowId) void refresh(true);
    };
    const updated = (_id: number, change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (tab.active && tab.windowId === windowId && (change.url !== undefined || change.status))
        void refresh(true);
    };
    const visibility = () => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    chrome.tabs.onActivated.addListener(activated);
    chrome.tabs.onUpdated.addListener(updated);
    document.addEventListener('visibilitychange', visibility);
    void refresh();
    return () => {
      active = false;
      chrome.tabs.onActivated.removeListener(activated);
      chrome.tabs.onUpdated.removeListener(updated);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [configured, keyId, relayUrl, siteAccessRevision, connected, connecting]);

  if (!configured || !site) return null;

  const blocked = site.mode === 'denied';
  const suggestion = state.siteAccessSuggestion;
  const matchedSuggestion =
    suggestion && sameCurrentSite(suggestion.target, site.target) ? suggestion : undefined;
  const suggestedMode = matchedSuggestion?.mode;
  const needsActions = site.mode === 'read-only' && suggestedMode === 'interactive';
  const quickAccess = blocked || needsActions;

  async function save(target: CurrentSiteTarget, mode: SiteMode, durationMinutes: number | null) {
    if (pending) return;
    const ok = await onSave({ type: 'remote-current-site-grant', target, mode, durationMinutes });
    if (ok) {
      setEditing((current) => (current === target ? null : current));
      if (matchedSuggestion && mode !== 'denied') onReturnToTask();
    }
  }

  return (
    <section
      className="current-site-access"
      data-restricted={quickAccess}
      aria-label={t('currentSiteAccess')}
    >
      <div className="current-site-access-summary">
        <span className="current-site-access-origin" title={site.target.origin}>
          {site.target.origin}
        </span>
        <span role="status">{t(modeLabels[site.mode])}</span>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          aria-expanded={editing !== null}
          disabled={pending}
          onClick={() => {
            if (editing) {
              setEditing(null);
            } else {
              setEditing(site.target);
              setMode(site.mode === 'denied' ? 'read-only' : site.mode);
              setDuration('1');
            }
          }}
        >
          {t(quickAccess ? 'currentSiteMoreSettings' : 'currentSiteAccess')}
        </button>
      </div>
      {quickAccess && !editing && (
        <>
          {matchedSuggestion && (
            <p className="settings-hint current-site-access-hint" role="status">
              {t(
                suggestedMode === 'interactive'
                  ? 'currentSiteNeedsActions'
                  : suggestedMode === 'read-only'
                    ? 'currentSiteNeedsRead'
                    : 'currentSiteTaskBlocked',
              )}
            </p>
          )}
          <div className="current-site-access-quick">
            {blocked && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={pending}
                onClick={() => void save(site.target, 'read-only', null)}
              >
                {t('currentSiteReadOnlyLongTerm')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={pending}
              onClick={() => void save(site.target, 'interactive', null)}
            >
              {t('currentSiteInteractiveLongTerm')}
            </button>
          </div>
          <p className="settings-hint current-site-access-expiry">{t('currentSiteUntilRevoked')}</p>
        </>
      )}
      {editing && (
        <form
          className="current-site-access-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(
              editing,
              mode,
              duration === 'permanent' ? null : Number(duration) * minutesPerDay,
            );
          }}
        >
          <p className="settings-hint">{t('siteAccessOriginHint')}</p>
          <div className="current-site-access-options">
            <label>
              <span>{t('siteAccess')}</span>
              <select
                className="select"
                value={mode}
                disabled={pending}
                onChange={(event) => setMode(siteModeSchema.parse(event.target.value))}
              >
                {Object.entries(modeLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t('siteAccessDuration')}</span>
              <select
                className="select"
                value={duration}
                disabled={pending}
                onChange={(event) => setDuration(event.target.value as keyof typeof durations)}
              >
                {Object.entries(durations).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="settings-hint">{t('currentSiteSaveHint')}</p>
          <button type="submit" className="btn btn-sm" disabled={pending}>
            {t('currentSiteSave')}
          </button>
        </form>
      )}
    </section>
  );
}
