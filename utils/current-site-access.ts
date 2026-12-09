import { z } from 'zod';
import { pageUrl } from './site-rules';

export const currentSiteTargetSchema = z
  .object({
    windowId: z.number().int().nonnegative(),
    tabId: z.number().int().nonnegative(),
    documentId: z.string().min(1).max(128),
    origin: z.string().max(2048),
    connection: z.string().min(1).max(128),
  })
  .strict();
export type CurrentSiteTarget = z.infer<typeof currentSiteTargetSchema>;

export function sameCurrentSite(a: CurrentSiteTarget, b: CurrentSiteTarget) {
  return (
    a.connection === b.connection &&
    a.windowId === b.windowId &&
    a.tabId === b.tabId &&
    a.documentId === b.documentId &&
    a.origin === b.origin
  );
}

// Policy-denied pages can be managed here. Chrome's own restricted pages and
// private tabs never become candidates, and no script is injected to inspect them.
export async function currentSiteDocument(windowId: number) {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  const url = pageUrl(tab?.url);
  if (
    tab?.id === undefined ||
    tab.windowId !== windowId ||
    tab.incognito ||
    tab.pendingUrl ||
    !url ||
    ['chromewebstore.google.com', 'chrome.google.com'].includes(url.hostname)
  )
    return null;
  const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  if (!frame?.documentId || frame.url !== tab.url) return null;
  // Read back the active tab after resolving the document to reject a concurrent tab switch.
  const [active] = await chrome.tabs.query({ active: true, windowId });
  if (active?.id !== tab.id || active.url !== frame.url || active.pendingUrl) return null;
  return {
    windowId,
    tabId: tab.id,
    documentId: frame.documentId,
    origin: url.origin,
    url: frame.url,
  };
}
