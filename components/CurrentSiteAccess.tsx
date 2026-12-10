import { useEffect, useState } from 'react';
import { z } from 'zod';
import {
  currentSiteTargetSchema,
  sameCurrentSite,
  type CurrentSiteTarget,
} from '../utils/current-site-access';
import type { RemoteRequest, RemoteState } from '../utils/remote';
import { siteModeSchema, type SiteMode } from '../utils/site-rules';
import { siteDurationSchema } from '../utils/site-access';
import { useI18n } from './LanguageProvider';
import './site-access.css';

const siteViewSchema = z.object({
  target: currentSiteTargetSchema,
  mode: siteModeSchema,
  durationMinutes: siteDurationSchema.optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
});
const modeLabels = {
  interactive: 'siteAccessInteractive',
  'read-only': 'siteAccessReadOnly',
  denied: 'siteAccessBlocked',
} as const;
const minutesPerDay = 1440;
const quickReadOnlyOptions = [
  ['currentSiteReadOnlyShortTerm', minutesPerDay],
  ['currentSiteReadOnlyLongTerm', null],
] as const;
const quickInteractiveOptions = [
  ['currentSiteInteractiveShortTerm', minutesPerDay],
  ['currentSiteInteractiveLongTerm', null],
] as const;
const durations = {
  [minutesPerDay]: 'siteAccess1Day',
  [7 * minutesPerDay]: 'siteAccess7Days',
  [30 * minutesPerDay]: 'siteAccess30Days',
  permanent: 'currentSiteLongTerm',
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
  const { t, locale } = useI18n();
  const [site, setSite] = useState<z.infer<typeof siteViewSchema> | null>(null);
  const [editing, setEditing] = useState<{
    target: CurrentSiteTarget;
    mode: SiteMode;
    duration: string;
    hasSavedRule: boolean;
    expiringBlock: boolean;
  } | null>(null);
  const [mode, setMode] = useState<SiteMode>('read-only');
  const [duration, setDuration] = useState(String(minutesPerDay));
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
        setEditing((draft) =>
          draft && fresh && sameCurrentSite(draft.target, fresh.target) ? draft : null,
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

  const savedDuration = site.durationMinutes;
  const defaultRule = savedDuration === undefined && site.expiresAt === undefined;
  if (defaultRule && site.mode === 'interactive') return null;

  const unchanged =
    editing?.hasSavedRule === true &&
    editing.mode === mode &&
    (mode === 'denied' ? !editing.expiringBlock : editing.duration === duration);
  const customDuration =
    typeof savedDuration === 'number' && !Object.hasOwn(durations, savedDuration);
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
      setSite((current) =>
        current &&
        sameCurrentSite(current.target, target) &&
        (current.mode !== mode || current.durationMinutes !== durationMinutes)
          ? { ...current, mode, durationMinutes, expiresAt: undefined }
          : current,
      );
      setEditing((current) => (current?.target === target ? null : current));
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
              const initialDuration =
                savedDuration === null && !blocked
                  ? 'permanent'
                  : String(blocked ? minutesPerDay : (savedDuration ?? minutesPerDay));
              setEditing({
                target: site.target,
                mode: site.mode,
                duration: initialDuration,
                hasSavedRule: !defaultRule,
                expiringBlock: blocked && typeof site.expiresAt === 'number',
              });
              setMode(site.mode);
              setDuration(initialDuration);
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
            {blocked &&
              quickReadOnlyOptions.map(([label, durationMinutes]) => (
                <button
                  key={label}
                  type="button"
                  className="btn btn-sm"
                  disabled={pending}
                  onClick={() => void save(site.target, 'read-only', durationMinutes)}
                >
                  {t(label)}
                </button>
              ))}
            {quickInteractiveOptions.map(([label, durationMinutes]) => (
              <button
                key={label}
                type="button"
                className="btn btn-sm"
                disabled={pending}
                onClick={() => void save(site.target, 'interactive', durationMinutes)}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <p className="settings-hint current-site-access-expiry">{t('currentSiteQuickExpiry')}</p>
        </>
      )}
      {editing && (
        <form
          className="current-site-access-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (unchanged) return;
            void save(
              editing.target,
              mode,
              mode === 'denied' || duration === 'permanent' ? null : Number(duration),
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
            {mode !== 'denied' && (
              <label>
                <span>{t('siteAccessDuration')}</span>
                <select
                  className="select"
                  value={duration}
                  disabled={pending}
                  onChange={(event) => setDuration(event.target.value)}
                >
                  {customDuration && (
                    <option value={savedDuration}>
                      {t('currentSiteSavedMinutes', { minutes: savedDuration })}
                    </option>
                  )}
                  {Object.entries(durations).map(([value, label]) => (
                    <option key={value} value={value}>
                      {t(label)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {defaultRule && <p className="settings-hint">{t('currentSiteDefaultRule')}</p>}
          {typeof site.expiresAt === 'number' && (
            <p className="settings-hint">
              {t('currentSiteExpiresAt', {
                time: new Date(site.expiresAt).toLocaleString(locale),
              })}
            </p>
          )}
          {mode === 'denied' && (
            <p className="settings-hint">{t('currentSiteDeniedUntilChanged')}</p>
          )}
          <p className="settings-hint">{t('currentSiteSaveHint')}</p>
          <button type="submit" className="btn btn-sm" disabled={pending || unchanged}>
            {t('currentSiteSave')}
          </button>
        </form>
      )}
    </section>
  );
}
