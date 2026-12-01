import { z } from 'zod';
import {
  AGENT_TASK_PAGE_CAPABILITY,
  conversationSchema,
  currentTabRefusal,
  taskStartError,
} from './agent-task-start';

/**
 * Recent task pages (#55): for one Agent conversation, the few tabs its
 * agent-started tasks actually operated, most recent first. A later start can
 * resume one of them (`target: 'task-page'`) after the user has switched to
 * another tab, keeping the original document and its unsaved state.
 *
 * The conversation is an opaque key chosen by the relay; the extension never
 * learns the chat behind it. Entries are scoped to the connection binding, live
 * in session storage (a recycled worker keeps them, a browser restart - which
 * also closes the tabs - drops them) and identify a page by tab + main-frame
 * documentId, so any reload or cross-document navigation invalidates it.
 */
export { AGENT_TASK_PAGE_CAPABILITY };
export const TASK_PAGES_KEY = 'recentTaskPages';
export const MAX_TASK_PAGES = 5;
export const MAX_TASK_CONVERSATIONS = 16;

const pageRefSchema = z.string().uuid();
export const taskPagesSchema = z.object({ conversation: conversationSchema }).strict();

export type TaskPage = {
  pageRef: string;
  tabId: number;
  windowId: number;
  documentId: string;
  url: string;
  title: string;
  operatedAt: number;
};
export type TaskPageState = 'available' | 'closed' | 'changed' | 'unavailable';
export type TaskPageSummary = Pick<TaskPage, 'pageRef' | 'url' | 'title' | 'operatedAt'> & {
  state: TaskPageState;
};

const pageSchema = z
  .object({
    pageRef: pageRefSchema,
    tabId: z.number().int(),
    windowId: z.number().int(),
    documentId: z.string().min(1).max(256),
    url: z.string().max(4000),
    title: z.string().max(300),
    operatedAt: z.number().int().nonnegative(),
  })
  .strict();
const storedSchema = z.record(z.string(), z.array(pageSchema).max(MAX_TASK_PAGES));

type Storage = {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};
const sessionStorage = (): Storage | undefined =>
  (globalThis as { chrome?: typeof chrome }).chrome?.storage?.session;

export class TaskPageRecord {
  private pages = new Map<string, TaskPage[]>();
  private loaded: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private revision = 0;

  constructor(private storage: () => Storage | undefined = sessionStorage) {}

  private key(binding: string, conversation: string) {
    return `${binding}\n${conversation}`;
  }

  private load() {
    this.loaded ??= (async () => {
      const revision = this.revision;
      const raw = (
        await this.storage()
          ?.get(TASK_PAGES_KEY)
          .catch(() => undefined)
      )?.[TASK_PAGES_KEY];
      // A clear() while the read was in flight wins over what was read.
      if (revision !== this.revision) return;
      const parsed = storedSchema.safeParse(raw);
      // Notes recorded before the load finished are newer; keep them.
      if (parsed.success)
        for (const [key, list] of Object.entries(parsed.data))
          if (!this.pages.has(key)) this.pages.set(key, list);
    })();
    return this.loaded;
  }

  private save() {
    const data = Object.fromEntries(this.pages);
    return this.storage()
      ?.set({ [TASK_PAGES_KEY]: data })
      .catch(() => {});
  }

  /** Recent pages for one conversation, most recently operated first. */
  async list(binding: string, conversation: string): Promise<TaskPage[]> {
    await this.load();
    return [...(this.pages.get(this.key(binding, conversation)) || [])];
  }

  /** The page to resume: an exact pageRef, or else the most recently operated one. */
  async pick(binding: string, conversation: string, pageRef?: string) {
    const list = await this.list(binding, conversation);
    return pageRef ? list.find((page) => page.pageRef === pageRef) : list[0];
  }

  /**
   * Records that the task operated `tabId` now. The tab is identified by its
   * current main-frame document, so a later reload or navigation is detected.
   * Notes are serialized and keep the call-time order.
   */
  note(binding: string, conversation: string, tabId: number, now = Date.now()) {
    if (!binding || !conversationSchema.safeParse(conversation).success) return Promise.resolve();
    const revision = this.revision;
    const work = this.queue.then(async () => {
      await this.load();
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.id !== tabId || tab.incognito || !tab.url) return;
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
      if (!frame?.documentId || revision !== this.revision) return;
      const key = this.key(binding, conversation);
      const list = this.pages.get(key) || [];
      const previous = list.find((page) => page.tabId === tabId);
      const page: TaskPage = {
        pageRef: previous?.pageRef || crypto.randomUUID(),
        tabId,
        windowId: tab.windowId,
        documentId: frame.documentId,
        url: tab.url.slice(0, 4000),
        title: (tab.title || '').slice(0, 300),
        operatedAt: Math.max(now, previous?.operatedAt || 0),
      };
      const next = [page, ...list.filter((entry) => entry.tabId !== tabId)]
        .sort((a, b) => b.operatedAt - a.operatedAt)
        .slice(0, MAX_TASK_PAGES);
      this.pages.delete(key);
      this.pages.set(key, next);
      // Least recently used conversations go first.
      while (this.pages.size > MAX_TASK_CONVERSATIONS)
        this.pages.delete(this.pages.keys().next().value!);
      await this.save();
    });
    this.queue = work.catch(() => {});
    return work.catch(() => {});
  }

  /** Forget everything (agent-start permission revoked). */
  clear() {
    this.revision++;
    this.pages.clear();
    this.loaded = Promise.resolve();
    const work = this.queue.then(() => this.save());
    this.queue = work.catch(() => {});
    return work;
  }
}

/**
 * Re-acquires a recorded page, or refuses with the specific reason. Never
 * activates, reloads or navigates the tab. Order matters: a page whose
 * document changed is reported as changed even if it is now a restricted page.
 */
export async function resolveTaskPage(page: TaskPage): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(page.tabId).catch(() => null);
  if (!tab || tab.id !== page.tabId) throw taskStartError('TASK_START_TAB_CLOSED');
  if (tab.incognito) throw taskStartError('TASK_START_PAGE_RESTRICTED');
  // A discarded tab has been unloaded by the browser; its unsaved state is gone.
  if (tab.discarded || tab.pendingUrl) throw taskStartError('TASK_START_PAGE_CHANGED');
  const frame = await chrome.webNavigation
    .getFrame({ tabId: page.tabId, frameId: 0 })
    .catch(() => null);
  if (!frame?.documentId || frame.documentId !== page.documentId)
    throw taskStartError('TASK_START_PAGE_CHANGED');
  const refusal = currentTabRefusal(tab);
  if (refusal) throw taskStartError(refusal);
  return tab;
}

const STATES: Record<string, TaskPageState> = {
  TASK_START_TAB_CLOSED: 'closed',
  TASK_START_PAGE_CHANGED: 'changed',
};

/**
 * What the Agent may see of a recorded page. Only the URL and title recorded
 * when the task operated it are returned, never what a changed tab shows now.
 */
export async function summarizeTaskPage(page: TaskPage): Promise<TaskPageSummary> {
  let state: TaskPageState = 'available';
  try {
    await resolveTaskPage(page);
  } catch (error) {
    state = STATES[(error as { code?: string }).code || ''] || 'unavailable';
  }
  return {
    pageRef: page.pageRef,
    url: page.url,
    title: page.title,
    operatedAt: page.operatedAt,
    state,
  };
}
