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
const requestCard = () => container.querySelector('.current-site-credential-request');
const renderWith = (state: object, back = vi.fn()) =>
  act(async () => {
    root.render(
      <CurrentSiteAccess
        state={{ ...initialRemoteState, configured: true, ...state }}
        pending={false}
        onSave={save}
        onReturnToTask={back}
      />,
    );
  });

it('shows the collapsed credential status line with remaining time and revokes it', async () => {
  site = { target, mode: 'interactive', durationMinutes: 1440, expiresAt: Date.now() + 1000 };
  const now = Date.now();
  const credential = {
    id: '11111111-1111-4111-8111-111111111111',
    origin: target.origin,
    createdAt: now - 1000,
    expiresAt: now + 3 * 86400_000 + 60_000,
  };
  const render = (credentials: unknown[]) =>
    renderWith({
      siteAccess: { grants: [], audit: [], defaults: [], credentials: credentials as never },
    });
  // No suggestion and no credential: no credential row at all (no "off" row).
  await render([]);
  expect(credentialRow()).toBeNull();
  expect(requestCard()).toBeNull();
  // An entry for another origin (other scheme) does not count.
  await render([{ ...credential, origin: 'http://accounts.example' }]);
  expect(credentialRow()).toBeNull();
  await render([credential]);
  expect(credentialRow()!.textContent).toContain('credentialStatusOn');
  expect(credentialRow()!.textContent).toContain('accessRemainingDays {"count":3}');
  expect(requestCard()).toBeNull();
  // The site-rule line is unchanged.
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

it('shows a long-term credential as such, without a remaining time', async () => {
  site = { target, mode: 'interactive' };
  await renderWith({
    siteAccess: {
      grants: [],
      audit: [],
      defaults: [],
      credentials: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          origin: target.origin,
          createdAt: Date.now() - 1000,
          expiresAt: null,
        },
      ],
    },
  });
  // A default-rule site normally shows nothing; a live credential shows the line.
  expect(credentialRow()!.textContent).toContain('credentialStatusOn');
  expect(credentialRow()!.textContent).toContain('credentialLongTerm');
  expect(credentialRow()!.textContent).not.toContain('accessRemaining');
  expect(credentialRow()!.textContent).not.toContain('credentialReadOnlyInactive');
});

it('marks a credential as not in effect while the site is read-only', async () => {
  const credentials = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      origin: target.origin,
      createdAt: Date.now() - 1000,
      expiresAt: null,
    },
  ];
  site = { target, mode: 'read-only' };
  await renderWith({ siteAccess: { grants: [], audit: [], defaults: [], credentials } });
  expect(credentialRow()!.textContent).toContain('credentialStatusOn');
  expect(credentialRow()!.textContent).toContain('credentialReadOnlyInactive');
});

it('shows the compact request card after a refused field; only the owner click grants', async () => {
  // Default rule (no saved grant) with actions allowed: normally hidden.
  site = { target, mode: 'interactive' };
  const back = vi.fn();
  await renderWith({}, back);
  expect(container.querySelector('.current-site-access')).toBeNull();
  await renderWith(
    { siteAccessSuggestion: { target, mode: 'interactive', sensitive: true } },
    back,
  );
  const card = requestCard()!;
  expect(card.querySelector('p')!.textContent).toBe(
    'credentialRequest {"origin":"https://accounts.example"}',
  );
  expect(card.textContent).toContain('credentialRequestHint');
  expect(container.querySelector('select')).toBeNull();
  expect(credentialRow()).toBeNull();
  const buttons = [...card.querySelectorAll<HTMLButtonElement>('button')];
  expect(buttons.map((button) => button.textContent)).toEqual([
    'credentialAllow1Day',
    'credentialAllow7Days',
    'credentialAllowLongTerm',
    'credentialDeny',
  ]);
  expect(buttons[0]!.className).toContain('btn-primary');
  expect(save).not.toHaveBeenCalled();
  await act(async () => buttons[1]!.click());
  // A separate permission: the site rule is not changed.
  expect(save).toHaveBeenLastCalledWith({
    type: 'remote-site-credential-grant',
    target,
    origin: target.origin,
    durationMinutes: 10080,
  });
  await act(async () => buttons[2]!.click());
  expect(save).toHaveBeenLastCalledWith({
    type: 'remote-site-credential-grant',
    target,
    origin: target.origin,
    durationMinutes: null,
  });
  expect(back).toHaveBeenCalled();
});

it('"Don\'t allow" only dismisses the prompt: no grant, no return to the task', async () => {
  site = { target, mode: 'interactive' };
  const back = vi.fn();
  await renderWith(
    { siteAccessSuggestion: { target, mode: 'interactive', sensitive: true } },
    back,
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.current-site-credential-deny')!.click(),
  );
  expect(save).toHaveBeenCalledExactlyOnceWith({ type: 'remote-site-credential-dismiss', target });
  expect(back).not.toHaveBeenCalled();
});

it('collapses the card into the status line once a credential exists', async () => {
  site = { target, mode: 'interactive' };
  await renderWith({
    siteAccessSuggestion: { target, mode: 'interactive', sensitive: true },
    siteAccess: {
      grants: [],
      audit: [],
      defaults: [],
      credentials: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          origin: target.origin,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 86400_000,
        },
      ],
    },
  });
  expect(requestCard()).toBeNull();
  expect(credentialRow()!.textContent).toContain('accessRemainingDays {"count":1}');
});

it('names and targets the refused frame origin for an embedded login frame', async () => {
  site = { target, mode: 'interactive' };
  await renderBar({
    target,
    mode: 'interactive',
    sensitive: true,
    credentialOrigin: 'https://login.widget.example',
  });
  expect(requestCard()!.textContent).toContain(
    'credentialRequest {"origin":"https://login.widget.example"}',
  );
  await act(async () => requestCard()!.querySelector<HTMLButtonElement>('button')!.click());
  expect(save).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-site-credential-grant',
    target,
    origin: 'https://login.widget.example',
    durationMinutes: 1440,
  });
});

it('shows the site status, remaining time and a single change button on line 1', async () => {
  site = { target, mode: 'read-only', durationMinutes: 1440, expiresAt: Date.now() + 2 * 3600_000 };
  await renderBar();
  const line = container.querySelector('.current-site-access-summary')!;
  expect(line.querySelector('.current-site-access-origin')!.getAttribute('title')).toBe(
    target.origin,
  );
  expect(line.querySelector('.current-site-access-origin')!.textContent).toBe(target.origin);
  expect(line.querySelector('[role=status]')!.textContent).toBe('siteAccessReadOnly');
  expect(line.textContent).toContain('accessRemainingHours {"count":2}');
  expect([...line.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
    'currentSiteChange',
    '×',
  ]);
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
  expect(container.textContent).not.toContain('credentialAllow1Day');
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
  expect(container.textContent).not.toContain('credentialAllow1Day');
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
  expect(container.textContent).toContain('credentialAllow1Day');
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
