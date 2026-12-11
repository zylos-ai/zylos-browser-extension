// Sidebar current-site owner delegation of password/key/OTP entry (#68).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CurrentSiteAccess } from '../../components/CurrentSiteAccess';
import { initialRemoteState, type RemoteRequest } from '../../utils/remote';

vi.mock('../../components/LanguageProvider', () => ({
  useI18n: () => ({ locale: 'en', t: (key: string) => key }),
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

it('shows the delegation checkbox only for Allow actions, off by default, and sends it', async () => {
  await open();
  expect(box()).toBeNull();
  const [mode, duration] = [...container.querySelectorAll<HTMLSelectElement>('form select')];
  await select(mode!, 'interactive');
  expect(box()!.checked).toBe(false);
  expect(container.textContent).toContain('siteAccessAllowSensitive');
  await select(duration!, 'permanent');
  await act(async () => box()!.click());
  expect([...duration!.querySelectorAll('option')].map((option) => option.value)).not.toContain(
    'permanent',
  );
  expect(duration!.value).toBe('43200');
  await submit();
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-current-site-grant',
    target,
    mode: 'interactive',
    durationMinutes: 43200,
    allowSensitive: true,
  });
});

it('does not send the flag when unchecked or for other access modes', async () => {
  await open();
  const [mode] = [...container.querySelectorAll<HTMLSelectElement>('form select')];
  await select(mode!, 'interactive');
  await submit();
  expect(save.mock.calls[0]![0]).not.toHaveProperty('allowSensitive');
  expect(save.mock.calls[0]![0]).toMatchObject({ mode: 'interactive' });
});

it('starts checked for a saved rule that already allows it', async () => {
  site = { ...site, mode: 'interactive', allowSensitive: true };
  site.durationMinutes = 1440;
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
  expect(box()!.checked).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('form button[type=submit]')!.disabled).toBe(
    true,
  );
  await act(async () => box()!.click());
  expect(container.querySelector<HTMLButtonElement>('form button[type=submit]')!.disabled).toBe(
    false,
  );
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
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-current-site-grant',
    target,
    mode: 'interactive',
    durationMinutes: 10080,
    allowSensitive: true,
  });
  expect(back).toHaveBeenCalled();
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
