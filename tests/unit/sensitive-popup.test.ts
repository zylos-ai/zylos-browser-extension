// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hideSensitivePopup,
  isConfirmationSender,
  showSensitivePopup,
} from '../../utils/sensitive-popup';

beforeEach(() => {
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      sendMessage: vi.fn(async () => {}),
      getContexts: vi.fn(async () => []),
    },
    tabs: { get: vi.fn(async () => ({ id: 7, windowId: 3 })) },
    action: {
      setPopup: vi.fn(async () => {}),
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      openPopup: vi.fn(async () => {}),
    },
    scripting: { executeScript: vi.fn() },
  });
});
afterEach(async () => {
  await hideSensitivePopup(7);
  vi.unstubAllGlobals();
});

describe('native sensitive confirmation', () => {
  it('opens a browser-owned popup for the task window without injecting into the page', async () => {
    expect(await showSensitivePopup(7, 'request-1')).toBe(true);
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: 'confirmation.html' });
    expect(chrome.action.openPopup).toHaveBeenCalledWith({ windowId: 3 });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    await hideSensitivePopup(7, 'request-1');
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: '' });
    expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ tabId: 7 });
  });

  it('refreshes an existing native popup instead of opening another window', async () => {
    vi.mocked(
      chrome.runtime.getContexts as (
        filter: chrome.runtime.ContextFilter,
      ) => Promise<chrome.runtime.ExtensionContext[]>,
    ).mockResolvedValueOnce([
      {
        contextType: 'POPUP',
        contextId: 'native-popup',
        windowId: -1,
        documentUrl: '',
      } as chrome.runtime.ExtensionContext,
    ]);
    expect(await showSensitivePopup(7, 'next-request')).toBe(true);
    expect(chrome.runtime.getContexts).toHaveBeenCalledWith({
      contextTypes: ['POPUP'],
    });
    expect(chrome.action.openPopup).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'sensitive-confirm-refresh' });
  });

  it('returns false when Chrome cannot open the popup so the sidebar remains usable', async () => {
    vi.mocked(chrome.action.openPopup).mockRejectedValueOnce(new Error('Popup unavailable'));
    expect(await showSensitivePopup(7, 'request-2')).toBe(false);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('opening succeeds even when the owner answers before openPopup resolves', async () => {
    let hidden: Promise<void> | undefined;
    vi.mocked(chrome.action.openPopup).mockImplementationOnce(async () => {
      // The answer clears the pending toolbar UI while the browser is still
      // acknowledging that it opened; the caller must keep the owner's answer.
      hidden = hideSensitivePopup(17, 'immediate-answer');
    });
    expect(await showSensitivePopup(17, 'immediate-answer')).toBe(true);
    await hidden;
    expect(chrome.action.setPopup).toHaveBeenLastCalledWith({ tabId: 17, popup: '' });
    expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ tabId: 17 });
  });

  it('cleanup without a pending popup does not broadcast a recursive refresh', async () => {
    await hideSensitivePopup(99);
    await hideSensitivePopup(99);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('accepts only the exact extension popup URL without a tab sender', () => {
    const native = { id: chrome.runtime.id, url: chrome.runtime.getURL('confirmation.html') };
    expect(isConfirmationSender(native)).toBe(true);
    for (const sender of [
      { ...native, tab: { id: 7 } },
      { ...native, frameId: 3 },
      { ...native, tab: { id: 7 }, frameId: 3 },
      { ...native, id: 'another-extension' },
      { ...native, url: 'https://example.com/' },
      { ...native, url: chrome.runtime.getURL('sidepanel.html') },
      { ...native, url: `${native.url}?forged=1` },
      { id: chrome.runtime.id },
      {},
    ])
      expect(isConfirmationSender(sender as chrome.runtime.MessageSender)).toBe(false);
  });
});
