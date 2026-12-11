// Sidebar current-site owner delegation of password/key/OTP entry (#68).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CurrentSiteAccess } from '../../components/CurrentSiteAccess';
import { initialRemoteState, type RemoteRequest } from '../../utils/remote';

vi.mock('../../components/LanguageProvider', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (key: string, params?: object) => (params ? `${key} ${JSON.stringify(params)}` : key),
  }),
}));

const target = {
  windowId: 1,
  tabId: 3,
  documentId: 'doc-1',
  origin: 'https://accounts.example',
  connection: 'conn-1',
};
let root: Root, container: HTMLDivElement;
let site: Record<string, unknown>;
let save: ReturnType<typeof vi.fn<(request: RemoteRequest) => Promise<boolean>>>;
const listener = { addListener: vi.fn(), removeListener: vi.fn() };
type StorageListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;
let stored: Record<string, unknown> = {};
const storageListeners = new Set<StorageListener>();
const notify = (changes: Record<string, { newValue?: unknown }>) =>
  storageListeners.forEach((fn) => fn(changes, 'local'));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  stored = {};
  storageListeners.clear();
  site = { target, mode: 'read-only', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  vi.stubGlobal('chrome', {
    windows: { getCurrent: vi.fn(async () => ({ id: 1 })) },
    runtime: { sendMessage: vi.fn(async () => ({ ok: true, value: site })) },
    tabs: { onActivated: listener, onUpdated: listener },
    storage: {
      local: {
        get: vi.fn(async () => ({ ...stored })),
        set: vi.fn(async (value: Record<string, unknown>) => {
          Object.assign(stored, value);
          notify(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { newValue: v }])));
        }),
        remove: vi.fn(async (key: string) => {
          delete stored[key];
          notify({ [key]: { newValue: undefined } });
        }),
      },
      onChanged: {
        addListener: (fn: StorageListener) => storageListeners.add(fn),
        removeListener: (fn: StorageListener) => storageListeners.delete(fn),
      },
    },
  });
  save = vi.fn(async () => true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () => {
    root.render(
      <CurrentSiteAccess
        state={{ ...initialRemoteState, configured: true }}
        pending={false}
        onSave={save}
        onReturnToTask={vi.fn()}
      />,
    );
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.current-site-access-summary button')!.click();
  });
}
async function select(element: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
      element,
      value,
    );
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const box = () => container.querySelector<HTMLInputElement>('.current-site-access-sensitive input');
const submit = () =>
  act(async () => {
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

it('keeps the site-rule editor free of the credential permission', async () => {
  await open();
  const [mode] = [...container.querySelectorAll<HTMLSelectElement>('form select')];
  await select(mode!, 'interactive');
  expect(container.querySelector('form input[type=checkbox]')).toBeNull();
  expect(
    [...container.querySelectorAll('form select option')].map(
      (o) => (o as HTMLOptionElement).value,
    ),
  ).toContain('permanent');
});

it('does not send the flag when unchecked or for other access modes', async () => {
  await open();
  const [mode] = [...container.querySelectorAll<HTMLSelectElement>('form select')];
  await select(mode!, 'interactive');
  await submit();
  expect(save.mock.calls[0]![0]).not.toHaveProperty('allowSensitive');
  expect(save.mock.calls[0]![0]).toMatchObject({ mode: 'interactive' });
});

const credentialRow = () => container.querySelector('.current-site-access-credential');

it('shows the separate credential row with remaining time and revokes it', async () => {
  site = { target, mode: 'interactive', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  const now = Date.now();
  const credential = {
    id: '11111111-1111-4111-8111-111111111111',
    origin: target.origin,
    createdAt: now - 1000,
    expiresAt: now + 3 * 86400_000 + 60_000,
  };
  const render = (credentials: unknown[]) =>
    act(async () => {
      root.render(
        <CurrentSiteAccess
          state={{
            ...initialRemoteState,
            configured: true,
            siteAccess: { grants: [], audit: [], defaults: [], credentials: credentials as never },
          }}
          pending={false}
          onSave={save}
          onReturnToTask={vi.fn()}
        />,
      );
    });
  await render([]);
  expect(credentialRow()!.textContent).toContain('credentialEntryOff');
  expect(credentialRow()!.textContent).toContain('currentSiteAllowSensitive1Day');
  // An entry for another origin (other scheme) does not count.
  await render([{ ...credential, origin: 'http://accounts.example' }]);
  expect(credentialRow()!.textContent).toContain('credentialEntryOff');
  await render([credential]);
  expect(credentialRow()!.textContent).toContain('credentialEntryOn');
  expect(credentialRow()!.textContent).toContain('credentialEntryDays');
  expect(credentialRow()!.textContent).not.toContain('currentSiteAllowSensitive1Day');
  // The site-rule row is unchanged.
  expect(container.querySelector('.current-site-access-summary [role=status]')!.textContent).toBe(
    'siteAccessInteractive',
  );
  const revoke = [...credentialRow()!.querySelectorAll('button')].find(
    (button) => button.textContent === 'siteAccessRevoke',
  )!;
  await act(async () => revoke.click());
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-site-credential-revoke',
    id: credential.id,
  });
});

it('offers a quick password/key/OTP grant after a refused field, only on the owner click', async () => {
  // Default rule (no saved grant) with actions allowed: normally hidden.
  site = { target, mode: 'interactive' };
  const back = vi.fn();
  const render = (suggestion?: unknown) =>
    act(async () => {
      root.render(
        <CurrentSiteAccess
          state={{
            ...initialRemoteState,
            configured: true,
            ...(suggestion ? { siteAccessSuggestion: suggestion as never } : {}),
          }}
          pending={false}
          onSave={save}
          onReturnToTask={back}
        />,
      );
    });
  await render();
  expect(container.querySelector('.current-site-access')).toBeNull();
  await render({ target, mode: 'interactive', sensitive: true });
  expect(container.textContent).toContain('currentSiteNeedsSensitive');
  expect(container.querySelector('select')).toBeNull();
  const buttons = [
    ...container.querySelectorAll<HTMLButtonElement>('.current-site-access-quick button'),
  ];
  expect(buttons.map((button) => button.textContent)).toEqual([
    'currentSiteAllowSensitive1Day',
    'currentSiteAllowSensitive7Days',
  ]);
  expect(save).not.toHaveBeenCalled();
  await act(async () => buttons[1]!.click());
  // A separate permission: the site rule is not changed.
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-site-credential-grant',
    target,
    origin: target.origin,
    durationMinutes: 10080,
  });
  expect(back).toHaveBeenCalled();
});

it('names and targets the refused frame origin for an embedded login frame', async () => {
  site = { target, mode: 'interactive' };
  await renderBar({
    target,
    mode: 'interactive',
    sensitive: true,
    credentialOrigin: 'https://login.widget.example',
  });
  expect(credentialRow()!.textContent).toContain('currentSiteNeedsSensitive');
  const hint = container.querySelector('.current-site-access-credential p:last-child')!;
  expect(hint.textContent).toBe('credentialEntryHint {"origin":"https://login.widget.example"}');
  await act(async () =>
    credentialRow()!.querySelector<HTMLButtonElement>('.current-site-access-quick button')!.click(),
  );
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-site-credential-grant',
    target,
    origin: 'https://login.widget.example',
    durationMinutes: 1440,
  });
});

it('does not offer the quick grant for another page or a blocked site', async () => {
  site = { target, mode: 'denied', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  await act(async () => {
    root.render(
      <CurrentSiteAccess
        state={{
          ...initialRemoteState,
          configured: true,
          siteAccessSuggestion: { target, mode: 'interactive', sensitive: true },
        }}
        pending={false}
        onSave={save}
        onReturnToTask={vi.fn()}
      />,
    );
  });
  expect(container.textContent).not.toContain('currentSiteAllowSensitive1Day');
  site = { target, mode: 'interactive' };
  await act(async () => {
    root.render(
      <CurrentSiteAccess
        state={{
          ...initialRemoteState,
          configured: true,
          siteAccessSuggestion: {
            target: { ...target, documentId: 'other' },
            mode: 'interactive',
            sensitive: true,
          },
        }}
        pending
        onSave={save}
        onReturnToTask={vi.fn()}
      />,
    );
  });
  expect(container.textContent).not.toContain('currentSiteAllowSensitive1Day');
});

const renderBar = (suggestion?: unknown) =>
  act(async () => {
    root.render(
      <CurrentSiteAccess
        state={{
          ...initialRemoteState,
          configured: true,
          ...(suggestion ? { siteAccessSuggestion: suggestion as never } : {}),
        }}
        pending={false}
        onSave={save}
        onReturnToTask={vi.fn()}
      />,
    );
  });

it('hides the idle bar with the close button, persists it and restores it from the preference', async () => {
  await renderBar();
  expect(container.querySelector('.current-site-access')).not.toBeNull();
  const close = container.querySelector<HTMLButtonElement>('.current-site-access-hide')!;
  expect(close.getAttribute('aria-label')).toBe('currentSiteHideBar');
  await act(async () => close.click());
  expect(stored).toEqual({ currentSiteBarHidden: true });
  expect(container.querySelector('.current-site-access')).toBeNull();
  // A fresh panel reads the saved preference.
  await act(async () => root.unmount());
  root = createRoot(container);
  await renderBar();
  expect(container.querySelector('.current-site-access')).toBeNull();
  const { setSiteBarVisible } = await import('../../utils/site-bar-preference');
  await act(async () => setSiteBarVisible(true));
  expect(stored).toEqual({});
  expect(container.querySelector('.current-site-access')).not.toBeNull();
});

it('still shows prompts a task needs while the bar is hidden', async () => {
  stored = { currentSiteBarHidden: true };
  site = { target, mode: 'interactive' };
  await renderBar({ target, mode: 'interactive', sensitive: true });
  expect(container.textContent).toContain('currentSiteAllowSensitive1Day');
  await act(async () => root.unmount());
  root = createRoot(container);
  site = { target, mode: 'read-only', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  await renderBar({ target, mode: 'interactive' });
  expect(container.textContent).toContain('currentSiteInteractiveShortTerm');
  await act(async () => root.unmount());
  root = createRoot(container);
  site = { target, mode: 'denied', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  await renderBar();
  expect(container.querySelector('.current-site-access')).toBeNull();
  await renderBar({ target });
  expect(container.textContent).toContain('currentSiteReadOnlyShortTerm');
});
