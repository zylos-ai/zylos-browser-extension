// Native browser UI: the website cannot move or restyle this authorization surface.
// Only the existing sensitiveAuth state machine may create or consume permissions.
export const CONFIRMATION_READ = 'sensitive-confirm-read';
export const CONFIRMATION_REFRESH = 'sensitive-confirm-refresh';

export function isConfirmationSender(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id &&
    sender.url === chrome.runtime.getURL('confirmation.html') &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    // A directly opened extension tab or frame is not the native action popup.
    !sender.tab
  );
}

// Chrome's action configuration is per tab. Serialize changes so a late show or
// hide cannot leave an old popup/badge attached after the request has ended.
const wanted = new Map<number, string>();
const queues = new Map<number, Promise<unknown>>();
function serial<T>(tabId: number, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(tabId) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(tabId, next);
  void next
    .finally(() => {
      if (queues.get(tabId) === next) queues.delete(tabId);
    })
    .catch(() => {});
  return next;
}

export async function showSensitivePopup(tabId: number, requestId: string): Promise<boolean> {
  wanted.set(tabId, requestId);
  try {
    return await serial(tabId, async () => {
      if (wanted.get(tabId) !== requestId) return false;
      const tab = await chrome.tabs.get(tabId);
      if (typeof tab.windowId !== 'number') return false;
      await chrome.action.setPopup({ tabId, popup: 'confirmation.html' });
      await chrome.action.setBadgeText({ tabId, text: '?' });
      if (wanted.get(tabId) !== requestId) return false;
      // A fast Agent retry may ask again while the previous answer's result is
      // still visible. Reuse that native popup instead of treating "already
      // open" as a failure and losing the new request.
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['POPUP' as chrome.runtime.ContextType],
      });
      if (contexts.length) {
        await chrome.runtime.sendMessage({ type: CONFIRMATION_REFRESH }).catch(() => {});
        return true;
      }
      if (wanted.get(tabId) !== requestId) return false;
      await chrome.action.openPopup({ windowId: tab.windowId });
      // An immediate owner answer can clear wanted while openPopup resolves.
      // Opening still succeeded; it must not be treated as a fallback that
      // invalidates the permission the owner just gave.
      return true;
    });
  } catch {
    // The caller keeps its original sidebar refusal/fallback; no permission is granted.
    return false;
  }
}

export async function hideSensitivePopup(tabId: number, requestId?: string): Promise<void> {
  if (requestId && wanted.get(tabId) !== requestId) return;
  const wasWaiting = wanted.has(tabId);
  wanted.delete(tabId);
  await serial(tabId, async () => {
    if (wanted.has(tabId)) return;
    await chrome.action.setPopup({ tabId, popup: '' }).catch(() => {});
    // Removing the tab override restores the global unread/task badge. An empty
    // string would hide that badge indefinitely on this tab.
    await chrome.action.setBadgeText({ tabId }).catch(() => {});
    // Dismissal alone never calls this: the toolbar keeps its waiting badge and
    // popup so the owner can reopen the unanswered request.
    if (wasWaiting)
      await chrome.runtime.sendMessage({ type: CONFIRMATION_REFRESH }).catch(() => {});
  });
}
