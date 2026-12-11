import { useEffect, useState } from 'react';

// Local UI preference: show the idle current-site permission bar in the sidebar.
// Prompts that need the owner's action are shown regardless.
export const SITE_BAR_HIDDEN_KEY = 'currentSiteBarHidden';

export async function setSiteBarVisible(visible: boolean): Promise<void> {
  if (visible) await chrome.storage.local.remove(SITE_BAR_HIDDEN_KEY);
  else await chrome.storage.local.set({ [SITE_BAR_HIDDEN_KEY]: true });
}

export function useSiteBarVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    let active = true;
    let changed = false;
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local' || !(SITE_BAR_HIDDEN_KEY in changes)) return;
      changed = true;
      setVisible(changes[SITE_BAR_HIDDEN_KEY]!.newValue !== true);
    };
    chrome.storage.onChanged?.addListener(listener);
    void chrome.storage.local
      .get(SITE_BAR_HIDDEN_KEY)
      .then((saved) => {
        if (active && !changed) setVisible(saved?.[SITE_BAR_HIDDEN_KEY] !== true);
      })
      .catch(() => {});
    return () => {
      active = false;
      chrome.storage.onChanged?.removeListener(listener);
    };
  }, []);
  return visible;
}
