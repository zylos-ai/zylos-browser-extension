import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskStartLedger, taskStartSchema } from '../../utils/agent-task-start';
import {
  MAX_TASK_CONVERSATIONS,
  MAX_TASK_PAGES,
  TASK_PAGES_KEY,
  TaskPageRecord,
  resolveTaskPage,
  summarizeTaskPage,
  taskPagesSchema,
  type TaskPage,
} from '../../utils/task-pages';

const BINDING = 'wss://relay.example/ext|abababababab';
const CONVERSATION = 'c'.repeat(32);
const OTHER = 'd'.repeat(32);
type Tab = { id: number; windowId: number; url: string; title?: string; [key: string]: unknown };
let tabs: Map<number, Tab>;
let documents: Map<number, string>;
let stored: Record<string, unknown>;
let uuid = 0;

beforeEach(() => {
  tabs = new Map();
  documents = new Map();
  stored = {};
  uuid = 0;
  vi.stubGlobal('crypto', {
    randomUUID: () => `33333333-3333-4333-8333-${String(++uuid).padStart(12, '0')}`,
  });
  vi.stubGlobal('chrome', {
    tabs: {
      get: vi.fn(async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return tab;
      }),
      query: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      reload: vi.fn(),
    },
    webNavigation: {
      getFrame: vi.fn(async ({ tabId }: { tabId: number }) =>
        documents.has(tabId)
          ? { documentId: documents.get(tabId), url: tabs.get(tabId)?.url }
          : null,
      ),
    },
    storage: {
      session: {
        get: vi.fn(async (key: string) => (key in stored ? { [key]: stored[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          stored = { ...stored, ...JSON.parse(JSON.stringify(items)) };
        }),
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const open = (id: number, url: string, title: string, document = `doc-${id}`) => {
  tabs.set(id, { id, windowId: 1, status: 'complete', url, title });
  documents.set(id, document);
};
// A: a half-filled form, C: a search page, B: the user's unrelated page.
const A = 10;
const B = 11;
const C = 12;
const operateAandC = async (record: TaskPageRecord) => {
  open(A, 'https://forms.example/apply', 'Application form');
  open(B, 'https://news.example/', 'News');
  open(C, 'https://search.example/?q=x', 'Search results');
  await record.note(BINDING, CONVERSATION, A, 1000);
  await record.note(BINDING, CONVERSATION, C, 2000);
};

it('orders pages by last operation, keeps one entry per tab and a stable pageRef', async () => {
  const record = new TaskPageRecord();
  await operateAandC(record);
  const list = await record.list(BINDING, CONVERSATION);
  expect(list.map((page) => page.tabId)).toEqual([C, A]);
  expect(list[1]).toMatchObject({
    tabId: A,
    windowId: 1,
    documentId: 'doc-10',
    url: 'https://forms.example/apply',
    title: 'Application form',
    operatedAt: 1000,
  });
  const refA = list[1]!.pageRef;
  await record.note(BINDING, CONVERSATION, A, 3000);
  const again = await record.list(BINDING, CONVERSATION);
  expect(again.map((page) => page.tabId)).toEqual([A, C]);
  expect(again[0]!.pageRef).toBe(refA);
  // "continue" = most recent; a named page = its exact pageRef.
  expect((await record.pick(BINDING, CONVERSATION))!.tabId).toBe(A);
  expect((await record.pick(BINDING, CONVERSATION, again[1]!.pageRef))!.tabId).toBe(C);
  expect(await record.pick(BINDING, CONVERSATION, '99999999-9999-4999-8999-999999999999')).toBe(
    undefined,
  );
});

it('serializes concurrent notes in call order', async () => {
  const record = new TaskPageRecord();
  open(A, 'https://forms.example/apply', 'Application form');
  open(C, 'https://search.example/', 'Search');
  const first = record.note(BINDING, CONVERSATION, A, 1000);
  const second = record.note(BINDING, CONVERSATION, C, 2000);
  await Promise.all([first, second]);
  expect((await record.list(BINDING, CONVERSATION)).map((page) => page.tabId)).toEqual([C, A]);
});

it('scopes pages to the conversation and the connection binding', async () => {
  const record = new TaskPageRecord();
  await operateAandC(record);
  expect(await record.list(BINDING, OTHER)).toEqual([]);
  expect(await record.list('wss://other.example/ext|cdcdcdcdcdcd', CONVERSATION)).toEqual([]);
  // No binding or an invalid key records nothing.
  await record.note('', CONVERSATION, A);
  await record.note(BINDING, 'not-a-key', A);
  expect(await record.list('', CONVERSATION)).toEqual([]);
});

it('bounds pages per conversation and the number of conversations', async () => {
  const record = new TaskPageRecord();
  for (let id = 1; id <= MAX_TASK_PAGES + 2; id++) {
    open(id, `https://site.example/${id}`, `Page ${id}`);
    await record.note(BINDING, CONVERSATION, id, id * 10);
  }
  const list = await record.list(BINDING, CONVERSATION);
  expect(list).toHaveLength(MAX_TASK_PAGES);
  expect(list[0]!.tabId).toBe(MAX_TASK_PAGES + 2);
  for (let n = 0; n <= MAX_TASK_CONVERSATIONS; n++)
    await record.note(BINDING, n.toString(16).padStart(32, '0'), 1, 10_000 + n);
  // The oldest conversation was evicted.
  expect(await record.list(BINDING, CONVERSATION)).toEqual([]);
  expect(
    await record.list(BINDING, MAX_TASK_CONVERSATIONS.toString(16).padStart(32, '0')),
  ).toHaveLength(1);
});

it('skips closed, private and document-less tabs', async () => {
  const record = new TaskPageRecord();
  await record.note(BINDING, CONVERSATION, 404);
  tabs.set(5, { id: 5, windowId: 1, url: 'https://private.example/', incognito: true });
  documents.set(5, 'doc');
  await record.note(BINDING, CONVERSATION, 5);
  tabs.set(6, { id: 6, windowId: 1, url: 'https://loading.example/' });
  await record.note(BINDING, CONVERSATION, 6);
  expect(await record.list(BINDING, CONVERSATION)).toEqual([]);
});

it('survives a worker restart through session storage and is cleared on revoke', async () => {
  const record = new TaskPageRecord();
  await operateAandC(record);
  expect(Object.keys(stored[TASK_PAGES_KEY] as object)).toEqual([`${BINDING}\n${CONVERSATION}`]);
  const restarted = new TaskPageRecord();
  expect((await restarted.list(BINDING, CONVERSATION)).map((page) => page.tabId)).toEqual([C, A]);
  // Corrupt storage is ignored, not trusted.
  stored[TASK_PAGES_KEY] = { x: [{ tabId: 'bad' }] };
  expect(await new TaskPageRecord().list(BINDING, 'x')).toEqual([]);
  await restarted.clear();
  expect(await restarted.list(BINDING, CONVERSATION)).toEqual([]);
  expect(stored[TASK_PAGES_KEY]).toEqual({});
});

it('a note in flight when permission is revoked is dropped', async () => {
  const record = new TaskPageRecord();
  open(A, 'https://forms.example/apply', 'Application form');
  const pending = record.note(BINDING, CONVERSATION, A);
  const cleared = record.clear();
  await Promise.all([pending, cleared]);
  expect(await record.list(BINDING, CONVERSATION)).toEqual([]);
});

it('a first storage load in flight when permission is revoked does not bring pages back', async () => {
  await operateAandC(new TaskPageRecord());
  const get = chrome.storage.session.get as ReturnType<typeof vi.fn>;
  get.mockClear();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  get.mockImplementationOnce(async (key: string) => {
    const result = key in stored ? { [key]: stored[key] } : {};
    await held;
    return result;
  });
  const record = new TaskPageRecord();
  const listing = record.list(BINDING, CONVERSATION);
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  await record.clear();
  release();
  await listing;
  expect(await record.list(BINDING, CONVERSATION)).toEqual([]);
  open(B, 'https://news.example/', 'News');
  await record.note(BINDING, CONVERSATION, B);
  expect((await record.list(BINDING, CONVERSATION)).map((entry) => entry.tabId)).toEqual([B]);
  expect(Object.values(stored[TASK_PAGES_KEY] as object).flat()).toHaveLength(1);
});

const page = (overrides: Partial<TaskPage> = {}): TaskPage => ({
  pageRef: '33333333-3333-4333-8333-000000000001',
  tabId: A,
  windowId: 1,
  documentId: 'doc-10',
  url: 'https://forms.example/apply',
  title: 'Application form',
  operatedAt: 1000,
  ...overrides,
});

it('resolves the recorded page only while it shows the same document', async () => {
  open(A, 'https://forms.example/apply', 'Application form');
  expect(await resolveTaskPage(page())).toMatchObject({ id: A });
  // A same-document URL change (hash/pushState) keeps the unsaved state.
  tabs.set(A, { ...tabs.get(A)!, url: 'https://forms.example/apply#step-2' });
  expect(await resolveTaskPage(page())).toMatchObject({ id: A });
  // Moving the tab to another window keeps the document as well.
  tabs.set(A, { ...tabs.get(A)!, windowId: 2 });
  expect(await resolveTaskPage(page())).toMatchObject({ id: A, windowId: 2 });
  expect(chrome.tabs.update).not.toHaveBeenCalled();
  expect(chrome.tabs.reload).not.toHaveBeenCalled();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
});

it.each([
  ['closed', () => tabs.delete(A), 'TASK_START_TAB_CLOSED'],
  ['reloaded', () => documents.set(A, 'doc-reloaded'), 'TASK_START_PAGE_CHANGED'],
  [
    'navigated to a browser page',
    () => {
      tabs.set(A, { ...tabs.get(A)!, url: 'chrome://newtab/' });
      documents.set(A, 'doc-newtab');
    },
    'TASK_START_PAGE_CHANGED',
  ],
  [
    'navigating',
    () => tabs.set(A, { ...tabs.get(A)!, pendingUrl: 'https://forms.example/next' }),
    'TASK_START_PAGE_CHANGED',
  ],
  ['discarded', () => tabs.set(A, { ...tabs.get(A)!, discarded: true }), 'TASK_START_PAGE_CHANGED'],
  [
    'now denied by site rules',
    () => {
      tabs.set(A, { ...tabs.get(A)!, url: 'https://www.paypal.com/myaccount' });
    },
    'TASK_START_SITE_DENIED',
  ],
  [
    'moved to a private window',
    () => tabs.set(A, { ...tabs.get(A)!, incognito: true }),
    'TASK_START_PAGE_RESTRICTED',
  ],
])('refuses a recorded page that was %s', async (_name, change, code) => {
  open(A, 'https://forms.example/apply', 'Application form');
  change();
  await expect(resolveTaskPage(page())).rejects.toMatchObject({ code });
  expect(await summarizeTaskPage(page())).toMatchObject({
    state:
      code === 'TASK_START_TAB_CLOSED'
        ? 'closed'
        : code === 'TASK_START_PAGE_CHANGED'
          ? 'changed'
          : 'unavailable',
  });
});

it('summaries expose only what the task saw, never what a changed tab shows now', async () => {
  open(A, 'https://private.example/inbox', 'My inbox', 'doc-other');
  expect(await summarizeTaskPage(page())).toEqual({
    pageRef: page().pageRef,
    url: 'https://forms.example/apply',
    title: 'Application form',
    operatedAt: 1000,
    state: 'changed',
  });
});

const base = {
  requestId: '22222222-2222-4222-8222-222222222222',
  prompt: 'Fill in the remaining two fields',
};
it('accepts a task-page start only with a conversation and an optional exact pageRef', () => {
  const resume = { ...base, target: 'task-page', conversation: CONVERSATION };
  expect(taskStartSchema.parse(resume)).toEqual(resume);
  const named = { ...resume, pageRef: page().pageRef };
  expect(taskStartSchema.parse(named)).toEqual(named);
  for (const changed of [
    { conversation: undefined },
    { conversation: 'CHAT-1' },
    { pageRef: '12' },
    { url: 'https://example.com/' },
    { tabId: A },
  ])
    expect(taskStartSchema.safeParse({ ...resume, ...changed }).success).toBe(false);
  // Earlier targets may name the conversation so their pages are recorded.
  expect(
    taskStartSchema.parse({ ...base, url: 'https://example.com/', conversation: CONVERSATION }),
  ).toMatchObject({ conversation: CONVERSATION });
  expect(
    taskStartSchema.parse({ ...base, target: 'current-tab', conversation: CONVERSATION }),
  ).toMatchObject({ conversation: CONVERSATION });
  expect(
    taskStartSchema.safeParse({ ...base, target: 'current-tab', pageRef: page().pageRef }).success,
  ).toBe(false);
  expect(taskPagesSchema.safeParse({ conversation: CONVERSATION }).success).toBe(true);
  expect(taskPagesSchema.safeParse({ conversation: CONVERSATION, extra: 1 }).success).toBe(false);
});

it('treats a different resume target under one request ID as a conflict', async () => {
  const ledger = new TaskStartLedger();
  const work = vi.fn(async () => ({
    requestId: base.requestId,
    taskId: 't',
    status: 'started' as const,
  }));
  const resume = { ...base, target: 'task-page' as const, conversation: CONVERSATION };
  await ledger.run(resume, work);
  expect(await ledger.run({ ...resume }, work)).toMatchObject({ status: 'existing' });
  await expect(ledger.run({ ...resume, pageRef: page().pageRef }, work)).rejects.toMatchObject({
    code: 'TASK_START_CONFLICT',
  });
  await expect(ledger.run({ ...base, target: 'current-tab' }, work)).rejects.toMatchObject({
    code: 'TASK_START_CONFLICT',
  });
  expect(work).toHaveBeenCalledTimes(1);
});
