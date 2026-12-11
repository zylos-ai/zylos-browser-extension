import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LanguageProvider } from '../../components/LanguageProvider';
import { RemotePanel } from '../../components/RemotePanel';
import { initialRemoteState, type RemoteState } from '../../utils/remote';
import markdownExample from '../fixtures/markdown-message.json';
import { selectionAttachment } from '../../utils/attachments';
import { formatTaskNotice } from '../../utils/task-notice';
import { readAttachmentFile } from '../../utils/file-attachments';
import { defaultBrowserName } from '../../utils/workspace/config';

vi.mock('../../utils/file-attachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/file-attachments')>()),
  readAttachmentFile: vi.fn(),
}));
const imagePreview = 'data:image/jpeg;base64,/9j/2Q==';
const imageFile = (name = 'photo.png') => new File(['image'], name, { type: 'image/png' });
async function addAttachments(files: File[], method: 'picker' | 'paste' | 'drop' = 'picker') {
  await act(async () => {
    if (method === 'picker') {
      const picker = container.querySelector<HTMLInputElement>('#attachment-upload')!;
      Object.defineProperty(picker, 'files', { configurable: true, value: files });
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const event = new Event(method, { bubbles: true, cancelable: true });
      Object.defineProperty(event, method === 'paste' ? 'clipboardData' : 'dataTransfer', {
        value: { files, types: ['Files'] },
      });
      input().dispatchEvent(event);
    }
  });
}

let root: Root;
let container: HTMLDivElement;
let state: RemoteState;
let send: ReturnType<typeof vi.fn>;
let listener: (message: unknown) => void;
let previewListener: (message: unknown) => void;
let previewDisconnect: () => void;
let previewPost: ReturnType<typeof vi.fn>;
let queryTabs: ReturnType<typeof vi.fn<() => Promise<chrome.tabs.Tab[]>>>;
let savedPreferences: Record<string, unknown>;
const input = () => container.querySelector<HTMLTextAreaElement>('#message')!;
async function click(selector: string) {
  await act(async () => {
    container.querySelector<HTMLButtonElement>(selector)!.click();
  });
}
async function enter(options: KeyboardEventInit = {}) {
  await act(async () => {
    input().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options }),
    );
  });
}
async function fill(selector: string, value: string) {
  await act(async () => {
    const el = container.querySelector(selector)!;
    const prototype =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function mount() {
  await act(async () => {
    root.render(
      <LanguageProvider>
        <RemotePanel />
      </LanguageProvider>,
    );
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(readAttachmentFile)
    .mockReset()
    .mockImplementation(async (file) =>
      file.type === 'image/png'
        ? {
            attachment: {
              id: crypto.randomUUID(),
              type: 'image',
              name: file.name,
              mimeType: 'image/png',
              bytes: 5,
              data: 'aW1hZ2U=',
            },
            preview: imagePreview,
          }
        : {
            attachment: {
              id: crypto.randomUUID(),
              type: 'file',
              name: file.name,
              mimeType: file.type || 'application/octet-stream',
              bytes: 5,
              data: 'aW1hZ2U=',
            },
          },
    );
  state = {
    ...initialRemoteState,
    configured: true,
    connected: true,
    steeringSupported: true,
    relayUrl: 'ws://localhost:3802/ext',
    chat: [],
  };
  send = vi.fn(async () => ({ ok: true, value: state }));
  savedPreferences = {};
  previewPost = vi.fn();
  queryTabs = vi.fn(async () => [
    {
      id: 3,
      windowId: 1,
      url: 'https://example.com/',
      title: 'Example',
      favIconUrl: 'https://example.com/favicon.ico',
    } as chrome.tabs.Tab,
  ]);
  vi.stubGlobal('chrome', {
    windows: { getCurrent: vi.fn(async () => ({ id: 1 })) },
    tabs: {
      query: queryTabs,
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    i18n: { getUILanguage: () => 'zh-CN' },
    storage: {
      local: {
        get: vi.fn(async () => ({ ...savedPreferences })),
        set: vi.fn(async (value: Record<string, unknown>) => {
          Object.assign(savedPreferences, value);
        }),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    runtime: {
      sendMessage: send,
      connect: vi.fn(() => ({
        postMessage: previewPost,
        disconnect: vi.fn(),
        onMessage: {
          addListener: (fn: typeof previewListener) => {
            previewListener = fn;
          },
        },
        onDisconnect: {
          addListener: (fn: typeof previewDisconnect) => {
            previewDisconnect = fn;
          },
        },
      })),
      onMessage: {
        addListener: (fn: typeof listener) => {
          listener = fn;
        },
        removeListener: vi.fn(),
      },
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

test.each([
  { mode: 'interactive', visible: false },
  { mode: 'read-only', visible: true },
  { mode: 'denied', visible: true },
  { mode: 'interactive', expiresAt: null, durationMinutes: null, visible: true },
])(
  'shows current site access for a restriction or saved rule ($mode, $visible)',
  async ({ visible, ...setting }) => {
    send.mockImplementation(async (request: { type: string }) => ({
      ok: true,
      value:
        request.type === 'remote-current-site'
          ? {
              target: {
                windowId: 1,
                tabId: 3,
                documentId: 'document',
                origin: 'https://example.com',
                connection: 'connection',
              },
              ...setting,
            }
          : state,
    }));
    await mount();
    expect(send).toHaveBeenCalledWith({ type: 'remote-current-site', windowId: 1 });
    expect(!!container.querySelector('.current-site-access')).toBe(visible);
  },
);

test('restored status uses the connected header and does not replay after reopening the panel', async () => {
  state.recovery = 'restored';
  await mount();
  expect(container.querySelector('.connection-status.is-connected')?.textContent).toContain(
    '连接已恢复',
  );
  expect(container.querySelector('.connection-feedback')).toBeNull();
  await act(async () => root.render(null));
  state.recovery = undefined;
  await mount();
  expect(container.querySelector('.connection-status')?.textContent).toContain('已连接');
  expect(container.textContent).not.toContain('连接已恢复');
});

test('saved and live Agent replies render Markdown while user messages retain their literal text', async () => {
  state.chat = [
    { role: 'user', text: '# Keep **this** literal', ts: 1 },
    { role: 'assistant', text: markdownExample.text, ts: 2, final: true },
  ];
  await mount();
  const reply = container.querySelector('.message.assistant .markdown-body')!;
  expect(reply.querySelector('h1')?.textContent).toBe('页面调研报告');
  expect(reply.querySelector('strong')?.textContent).toBe('结论：');
  expect(reply.querySelector('em')?.textContent).toBe('价格并非唯一因素');
  expect(reply.querySelector('blockquote')?.textContent).toContain('安装方便');
  expect(reply.querySelector('ol > li')?.textContent).toContain('核实原始来源');
  expect(reply.querySelectorAll('table tbody tr')).toHaveLength(2);
  expect(reply.querySelectorAll('table th')).toHaveLength(4);
  expect(reply.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(true);
  expect(reply.querySelector<HTMLInputElement>('input[type=checkbox]')?.disabled).toBe(true);
  expect(reply.querySelector('del')?.textContent).toBe('未经核实的说法');
  expect(reply.querySelector('pre code')?.textContent).toContain(
    'const result = await browser.snapshot',
  );
  const source = reply.querySelector<HTMLAnchorElement>('a[href^="https:"]')!;
  expect(source.href).toBe('https://example.com/report?source=browser&view=full');
  expect(source.target).toBe('_blank');
  expect(source.rel).toBe('noopener noreferrer');
  expect(container.querySelector('.message.user')?.textContent).toBe('# Keep **this** literal');
  expect(container.querySelector('.message.user h1')).toBeNull();
  state.chat.push({
    role: 'assistant',
    text: '## 继续整理\n\n已完成 **两项**。',
    ts: 3,
    final: false,
  });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelectorAll('.markdown-body h2')[0]?.textContent).toBe('主要发现');
  expect([...container.querySelectorAll('.markdown-body h2')].at(-1)?.textContent).toBe('继续整理');
});

test('Markdown cannot inject HTML or executable URLs, and footnotes stay within each message', async () => {
  const text = [
    '<script>window.injected = true</script>',
    '',
    '<img src="https://example.com/tracker" onerror="window.injected=true">',
    '',
    '[unsafe](javascript:alert%281%29)',
    '',
    '[encoded](jav&#x61;script:alert%281%29)',
    '',
    '[relative](/settings)',
    '',
    '[file](file:///tmp/file)',
    '',
    '![blocked](data:image/png;base64,AAAA)',
    '',
    '```html',
    '<img onerror="alert(1)">',
    '```',
    '',
    'Note[^one]',
    '',
    '[^one]: A footnote.',
  ].join('\n');
  state.chat = [
    { role: 'assistant', text, ts: 1 },
    { role: 'assistant', text, ts: 2 },
  ];
  await mount();
  expect(container.querySelector('.markdown-body :is(script, img, iframe, [onerror])')).toBeNull();
  expect(
    container.querySelector('a[href^="javascript:"], a[href^="file:"], a[href="/settings"]'),
  ).toBeNull();
  expect(container.querySelector('pre code')?.textContent).toContain('<img onerror="alert(1)">');
  const references = [...container.querySelectorAll<HTMLAnchorElement>('a[data-footnote-ref]')];
  expect(references).toHaveLength(2);
  expect(references[0]!.getAttribute('href')).not.toBe(references[1]!.getAttribute('href'));
  for (const link of references) {
    const target = document.getElementById(link.getAttribute('href')!.slice(1));
    expect(target?.closest('.markdown-body')).toBe(link.closest('.markdown-body'));
    expect(link.target).toBe('');
  }
});

test('starter prompts fill the composer and require a separate send; IME and Shift+Enter do not send', async () => {
  await mount();
  expect(container.querySelector('.current-page')).toBeNull();
  expect(container.querySelector('.selection-chip')).toBeNull();
  send.mockClear();
  await click('.starter');
  expect(input().value).toBe('把当前页面这篇文章总结成 5 个要点');
  expect(document.activeElement).toBe(input());
  expect(send).not.toHaveBeenCalled();
  await enter({ shiftKey: true });
  await enter({ isComposing: true });
  await enter({ keyCode: 229 });
  expect(send).not.toHaveBeenCalled();
  await enter();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: 'remote-chat-send',
    message: {
      role: 'user',
      content: [{ type: 'text', text: '把当前页面这篇文章总结成 5 个要点' }],
    },
    windowId: 1,
    tabId: 3,
  });
  expect(input().value).toBe('');
});

test('selected text appears above the composer, survives focus and failed send, and is consumed once', async () => {
  vi.useFakeTimers();
  let text = 'Quoted passage\nSecond line';
  Object.assign(chrome, {
    scripting: {
      executeScript: vi.fn(async () => [
        {
          frameId: 0,
          documentId: 'doc-1',
          result: { url: 'https://example.com/', text, truncated: false },
        },
      ]),
    },
  });
  await mount();
  expect(container.querySelector('.current-page')).toBeNull();
  const trigger = container.querySelector<HTMLButtonElement>('.selection-chip-label')!;
  const tooltip = container.querySelector<HTMLElement>('.selection-tooltip')!;
  expect(trigger.textContent).toBe('');
  expect(trigger.getAttribute('aria-label')).toContain('Example');
  const icon = trigger.querySelector('img')!;
  expect(icon.getAttribute('src')).toBe('https://example.com/favicon.ico');
  await act(async () => icon.dispatchEvent(new Event('error')));
  expect(trigger.querySelector('img')).toBeNull();
  expect(trigger.querySelector('svg')).not.toBeNull();
  expect(tooltip.hidden).toBe(true);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  expect(tooltip.hidden).toBe(false);
  expect(tooltip.textContent).toContain(text);
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
  });
  expect(tooltip.hidden).toBe(true);
  await act(async () => trigger.focus());
  expect(tooltip.hidden).toBe(false);
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(tooltip.hidden).toBe(true);
  expect(container.querySelector('.composer-field .selection-quote')?.textContent).toContain(text);
  await act(async () => input().focus());
  await fill('#message', 'Explain this selection');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.composer-field .selection-quote')?.textContent).toContain(
    'Quoted passage',
  );
  send.mockResolvedValueOnce({ ok: false, error: 'ui.error.sendFailed' });
  await enter();
  expect(input().value).toBe('Explain this selection');
  expect(container.querySelector('.selection-quote')).not.toBeNull();
  text = 'Quoted passage\nSecond line';
  await enter();
  expect(send).toHaveBeenLastCalledWith({
    type: 'remote-chat-send',
    windowId: 1,
    tabId: 3,
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'Explain this selection' },
        {
          id: expect.any(String),
          type: 'quote',
          text,
          truncated: false,
          source: {
            tabId: 3,
            documentId: 'doc-1',
            url: 'https://example.com/',
            title: 'Example',
          },
        },
      ],
    },
  });
  expect(input().value).toBe('');
  expect(container.querySelector('.composer-field .selection-quote')).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1201);
  });
  expect(container.querySelector('.composer-field .selection-quote')).toBeNull();
});

test('cancelling or removing a quote prevents sending it, and history shows only the user message', async () => {
  vi.useFakeTimers();
  let text = 'First selection';
  Object.assign(chrome, {
    scripting: {
      executeScript: vi.fn(async () => [
        {
          frameId: 0,
          documentId: 'doc-1',
          result: { url: 'https://example.com/', text, truncated: false },
        },
      ]),
    },
  });
  await mount();
  text = '';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-chip')).toBeNull();
  await fill('#message', 'Selection cancelled');
  await enter();
  expect(send).toHaveBeenLastCalledWith({
    type: 'remote-chat-send',
    message: { role: 'user', content: [{ type: 'text', text: 'Selection cancelled' }] },
    windowId: 1,
    tabId: 3,
  });
  text = 'First selection';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-chip')).not.toBeNull();
  await click('.selection-quote-remove');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1201);
  });
  expect(container.querySelector('.selection-quote')).toBeNull();
  await fill('#message', 'No quote');
  await enter();
  expect(send).toHaveBeenLastCalledWith({
    type: 'remote-chat-send',
    message: { role: 'user', content: [{ type: 'text', text: 'No quote' }] },
    windowId: 1,
    tabId: 3,
  });
  text = '<img src=x onerror=alert(1)> **New selection**';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-quote blockquote')?.textContent).toBe(text);
  state.chat.push({
    role: 'user',
    text: 'Explain',
    ts: 1,
    page: { url: 'https://example.com/', title: 'Example', status: 'excerpt' },
    attachments: [
      selectionAttachment({
        text,
        truncated: false,
        tabId: 3,
        documentId: 'doc-1',
        url: 'https://example.com/',
        title: 'Example',
      }),
    ],
  });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.message.user')?.textContent).toBe('Explain');
  expect(container.querySelector('.message.user .selection-quote')).toBeNull();
  expect(container.querySelector('.message.user .message-page')).toBeNull();
  expect(container.querySelector('.selection-quote img')).toBeNull();
  expect(container.querySelector('.message.user .selection-quote-remove')).toBeNull();
});

test('same-URL reload and switching tabs clear the old quote, and hidden panels stop selection reads', async () => {
  vi.useFakeTimers();
  let documentId = 'doc-1',
    text = 'Old quote';
  const reading = vi.fn(async () => [
    { frameId: 0, documentId, result: { url: 'https://example.com/', text, truncated: false } },
  ]);
  Object.assign(chrome, { scripting: { executeScript: reading } });
  await mount();
  documentId = 'doc-2';
  text = '';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-quote')).toBeNull();
  text = 'New quote';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-quote')?.textContent).toContain(text);
  vi.mocked(
    chrome.tabs.query as (query: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>,
  ).mockResolvedValue([{ id: 9, windowId: 1, url: 'https://other.example/' } as chrome.tabs.Tab]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(601);
  });
  expect(container.querySelector('.selection-quote')).toBeNull();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  const before = reading.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(reading).toHaveBeenCalledTimes(before);
});

test.each([{ loopActive: true }, { chatBusy: true }])(
  'a running task switches between Stop and Send for successive updates: %j',
  async (busy) => {
    Object.assign(state, busy);
    await mount();
    expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('停止任务');
    expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
    send.mockClear();
    await enter();
    expect(send).not.toHaveBeenCalled(); // Enter in an empty draft must never stop the task.
    await fill('#message', 'Only Chinese videos');
    send.mockClear();
    expect(input().disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
    expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
    expect(container.querySelector('#send rect')).toBeNull();
    await enter();
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'remote-chat-send',
      message: { role: 'user', content: [{ type: 'text', text: 'Only Chinese videos' }] },
      windowId: 1,
      tabId: 3,
    });
    expect(input().value).toBe('');
    expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('停止任务');
    await fill('#message', 'Under ten minutes');
    await click('#send');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.some(([m]) => m.type === 'remote-stop')).toBe(false);
    await click('#send');
    expect(send).toHaveBeenLastCalledWith({ type: 'remote-stop' });
  },
);

test('Stop preserves a newly typed draft while awaiting confirmation, then switches back to Send', async () => {
  state.loopActive = true;
  await mount();
  let finishStop!: (value: unknown) => void;
  send.mockClear().mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishStop = resolve;
      }),
  );
  await click('#send');
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'remote-stop' });
  await fill('#message', 'New instructions');
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('正在停止…');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(true);
  await enter();
  await click('#send');
  expect(send).toHaveBeenCalledTimes(1);
  state.loopActive = false;
  await act(async () => finishStop({ ok: true, value: state }));
  expect(input().value).toBe('New instructions');
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
});

test('an attachment-only draft switches Stop to Send and removing it restores Stop', async () => {
  state.loopActive = true;
  await mount();
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('停止任务');
  await addAttachments([imageFile()]);
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
  await click('.attachment-item-remove');
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('停止任务');
});

test('an older relay keeps the draft without showing a square stop button', async () => {
  Object.assign(state, { loopActive: true, steeringSupported: false });
  await mount();
  await fill('#message', 'More instructions');
  send.mockClear();
  await enter();
  expect(send).not.toHaveBeenCalled();
  expect(input().value).toBe('More instructions');
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(true);
});

test('Agent-started prompts are labelled instead of attributed to the user', async () => {
  state.chat = [
    { id: 'mine', role: 'user', text: 'My request', ts: 1 },
    { id: 'agent', role: 'user', origin: 'agent', text: 'Agent request', ts: 2 },
  ];
  await mount();
  const [mine, agent] = [...container.querySelectorAll('article.message.user')];
  expect(mine!.getAttribute('aria-label')).toBe('你');
  expect(mine!.querySelector('.system-label')).toBeNull();
  expect(agent!.getAttribute('aria-label')).toBe('Agent 发起');
  expect(agent!.querySelector('.system-label')!.textContent).toBe('Agent 发起');
});

test('a follow-up renders like an Agent reply, names its task and is marked read when shown', async () => {
  state.chat = [
    { id: 'task-1', role: 'user', text: 'Ask a reviewer\nthen report', ts: 1, loopStatus: 'done' },
    { id: 'r1', role: 'assistant', text: 'I will report back.', ts: 2, final: true },
    {
      id: 'append:1',
      role: 'assistant',
      text: 'Review **done**.',
      ts: 3,
      final: true,
      followUp: true,
      taskId: 'task-1',
      unread: true,
    },
  ];
  await mount();
  const reply = [...container.querySelectorAll('article.message.assistant')].at(-1)!;
  expect(reply.querySelector('.follow-up-label')!.textContent).toBe('后续回复');
  expect(reply.querySelector('.follow-up-origin')!.textContent).toBe('关于：Ask a reviewer');
  expect(reply.querySelector('.markdown-body strong')!.textContent).toBe('done');
  expect(reply.querySelector('button')).toBeNull();
  expect(send).toHaveBeenCalledWith({ type: 'remote-chat-read' });
  const first = container.querySelectorAll('article.message.assistant')[0]!;
  expect(first.querySelector('.follow-up-label')).toBeNull();
});

test('a follow-up to an earlier task does not end the progress of the running one', async () => {
  state.chat = [
    { id: 'task-1', role: 'user', text: 'Earlier', ts: 1, loopStatus: 'done' },
    { id: 'r1', role: 'assistant', text: 'Earlier answer', ts: 2, final: true },
    {
      id: 'task-2',
      role: 'user',
      text: 'Now running',
      ts: 3,
      loopStatus: 'active',
      delivery: 'queued',
    },
    {
      id: 'append:1',
      role: 'assistant',
      text: 'Late result for the earlier task',
      ts: 4,
      final: true,
      followUp: true,
      taskId: 'task-1',
    },
  ];
  await mount();
  expect(container.querySelector('.reply-status')).not.toBeNull();
  expect(send).not.toHaveBeenCalledWith({ type: 'remote-chat-read' });
});

test('legacy progress keeps its timing but no longer expands local browser steps', async () => {
  state.chat = [
    { id: 'question', role: 'user', text: '看看当前页面', ts: 1 },
    {
      id: 'tools-1',
      role: 'system',
      text: '',
      ts: 2,
      toolRun: {
        status: 'running',
        total: 2,
        failed: 0,
        startedAt: 2,
        steps: [
          {
            id: 's1',
            number: 1,
            method: 'snapshot',
            status: 'success',
            queuedAt: 2,
            startedAt: 3,
            endedAt: 203,
          },
          {
            id: 's2',
            number: 2,
            method: 'click',
            status: 'running',
            queuedAt: 204,
            startedAt: 205,
          },
        ],
      },
    },
  ];
  await mount();
  const toggle = () => container.querySelector<HTMLButtonElement>('.tool-activity-toggle')!;
  const body = () => container.querySelector<HTMLElement>('.tool-activity-body')!;
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  expect(body().hidden).toBe(false);
  expect(toggle().textContent).toContain('正在操作页面');
  expect(container.querySelector('.message-list .tool-activity')).not.toBeNull();
  expect(body().textContent).toContain('等待 Agent 输出进展');
  expect(body().textContent).not.toContain('读取页面内容');
  expect(container.querySelector('.tool-diagnostics')).toBeNull();
  expect(body().textContent).not.toMatch(/snapshot|click|成功|失败|执行中/);
  const run = state.chat[1]!.toolRun!;
  run.status = 'completed';
  run.endedAt = 1402;
  run.failed = 1;
  run.steps[1]!.status = 'error';
  run.steps[1]!.errorCode = 'STALE_REF';
  run.steps[1]!.endedAt = 1200;
  state.chat.push({ role: 'assistant', text: '已处理', ts: 1402, final: true });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  expect(body().hidden).toBe(true);
  expect(toggle().textContent).toBe('用时 0:01');
  await click('.tool-activity-toggle');
  expect(body().hidden).toBe(false);
  expect(container.querySelector('.tool-activity')?.textContent).not.toMatch(
    /STALE_REF|成功|异常|失败/,
  );
  expect(run.steps[1]!.errorCode).toBe('STALE_REF'); // Presentation keeps the original evidence intact.
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(body().hidden).toBe(false);
});

test('legacy progress includes initial waiting time and freezes at completion without a browser log', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  state.chat = [
    { role: 'user', text: 'Read pages', ts: start },
    {
      role: 'system',
      text: '',
      ts: start + 1000,
      toolRun: {
        status: 'running',
        total: 30,
        failed: 0,
        startedAt: start + 1000,
        steps: Array.from({ length: 30 }, (_, i) => ({
          id: `step-${i}`,
          number: i + 1,
          method: i % 2 ? 'back' : 'open',
          status: i === 29 ? 'running' : 'success',
          queuedAt: start + 1000,
        })),
      },
    },
  ];
  await mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(69_000);
  });
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('1:09');
  expect(container.querySelectorAll('.tool-overview li')).toHaveLength(0);
  expect(container.querySelector('.tool-activity-body')?.textContent).not.toMatch(
    /打开页面|返回上一页/,
  );
  const run = state.chat[1]!.toolRun!;
  run.status = 'completed';
  run.endedAt = start + 689_000;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('用时 11:29');
  expect(container.querySelector('.tool-activity-dot')).toBeNull();
  expect(container.querySelector<HTMLElement>('.tool-activity-body')?.hidden).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('用时 11:29');
});

test('Agent phase descriptions appear as plain text and tool states remain specific', async () => {
  state.chat = [
    { role: 'user', text: '看看后面的内容', ts: Date.now() },
    {
      role: 'system',
      text: '',
      ts: Date.now(),
      toolRun: {
        status: 'running',
        startedAt: Date.now(),
        total: 1,
        failed: 0,
        steps: [
          {
            id: 's1',
            number: 1,
            method: 'scroll',
            status: 'running',
            queuedAt: Date.now(),
            summary: '继续查看后面的应用，补齐下载量数据。 <b>原文</b>',
          },
        ],
      },
    },
  ];
  await mount();
  expect(container.querySelector('.tool-activity-title')?.textContent).toBe('正在滚动查看更多内容');
  expect(container.querySelector('.tool-activity-context')).toBeNull();
  expect(container.querySelector('.tool-overview')).toBeNull();
  const run = state.chat[1]!.toolRun!;
  run.steps[0]!.status = 'success';
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.tool-activity-title')?.textContent).toContain('补齐下载量');
  expect(container.querySelector('.tool-activity-title b')).toBeNull();
  run.status = 'completed';
  run.endedAt = Date.now();
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.tool-activity-context')).toBeNull();
  await click('.tool-activity-toggle');
  expect(container.querySelector('.tool-overview')).toBeNull();
});

test('Thinking defaults open, respects manual collapse across updates, and retains history after completion', async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const history: NonNullable<RemoteState['chat'][number]['agentHistory']> = {
    status: 'running',
    startedAt: now,
    dropped: 0,
    events: [
      { id: 'text-1', kind: 'commentary', at: now, text: '先核对数据来源。\n<b>保持原文</b>' },
      {
        id: 'cmd-1',
        kind: 'tool',
        at: now + 1000,
        endedAt: now + 3000,
        category: 'command',
        tool: 'exec_command',
        detail: 'python3',
      },
    ],
  };
  state.loopActive = true;
  state.chat = [
    {
      id: 'task',
      role: 'user',
      text: 'Research',
      ts: now,
      loopStatus: 'active',
      agentHistory: history,
    },
  ];
  await mount();
  const body = () => container.querySelector<HTMLElement>('.tool-activity-body')!;
  const update = () => act(async () => listener({ type: 'remote-updated', state }));
  expect(body().hidden).toBe(false);
  expect(body().textContent).toContain('先核对数据来源。');
  expect(body().textContent).toContain('exec_command');
  expect(body().querySelector('b')).toBeNull();
  state.chat.push({
    role: 'system',
    text: '',
    ts: now + 5,
    toolRun: {
      status: 'running',
      startedAt: now,
      total: 1,
      failed: 0,
      steps: [{ id: 'local', number: 1, method: 'snapshot', status: 'success', queuedAt: now }],
    },
  });
  state.chat.push({
    id: 'update',
    taskId: 'task',
    role: 'user',
    text: 'More context',
    ts: now + 10,
  });
  history.events.push({
    id: 'text-2',
    kind: 'commentary',
    at: now + 5000,
    text: '已经找到三个来源，继续核对差异。',
  });
  await update();
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  expect(body().hidden).toBe(false);
  expect(container.querySelector('.message-list')?.lastElementChild).toBe(
    container.querySelector('.tool-activity'),
  );
  expect(container.querySelector('.tool-activity')?.previousElementSibling?.textContent).toBe(
    'More context',
  );
  expect(body().textContent).not.toMatch(/snapshot|读取页面内容|已收到补充|已加入当前任务/);
  expect(body().querySelectorAll('li')).toHaveLength(3);
  await click('.tool-activity-toggle');
  await update();
  expect(body().hidden).toBe(true);
  await click('.tool-activity-toggle');
  expect(body().hidden).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(69_000);
  });
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('1:09');
  history.status = 'completed';
  history.endedAt = now + 689_000;
  state.chat[0]!.loopStatus = 'done';
  state.chat.push({ role: 'assistant', text: 'Report', ts: now + 689_000, final: true });
  await update();
  expect(body().hidden).toBe(true);
  expect(container.querySelector('.message-list')?.lastElementChild).toBe(
    container.querySelector('.message.assistant'),
  );
  expect(container.querySelector('.message.assistant')?.previousElementSibling).toBe(
    container.querySelector('.tool-activity'),
  );
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('用时 11:29');
  await click('.tool-activity-toggle');
  expect(body().textContent).toContain('已经找到三个来源');
  expect(body().querySelectorAll('li')).toHaveLength(3);
  await act(async () => {
    root.unmount();
  });
  root = createRoot(container);
  await mount();
  expect(body().hidden).toBe(true);
  await click('.tool-activity-toggle');
  expect(body().querySelectorAll('li')).toHaveLength(3);
});

test('failed sends retain the draft; an in-flight send cannot erase the next message or submit twice', async () => {
  await mount();
  await fill('#message', '保留这条消息');
  send.mockResolvedValueOnce({ ok: false, error: '连接中断' });
  await enter();
  expect(input().value).toBe('保留这条消息');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('连接中断');
  let resolve!: (value: unknown) => void;
  send.mockClear().mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  await enter();
  await enter();
  expect(send).toHaveBeenCalledTimes(1);
  await fill('#message', '接着输入的新消息');
  await act(async () => {
    resolve({ ok: true, value: state });
  });
  expect(input().value).toBe('接着输入的新消息');
});

test('Stop during tab capture prevents a late send and retains the unsent draft', async () => {
  await mount();
  let finishWindow!: (value: chrome.windows.Window) => void;
  vi.mocked(chrome.windows.getCurrent).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishWindow = resolve;
      }),
  );
  await fill('#message', 'Still gathering the current tab');
  send.mockClear();
  await enter();
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
  await click('#stop-current-task');
  await act(async () => finishWindow({ id: 1 } as chrome.windows.Window));
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'remote-stop' });
  expect(input().value).toBe('Still gathering the current tab');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test('a cancelled in-flight send cannot restore busy state or display a late send error', async () => {
  await mount();
  let finishSend!: (value: unknown) => void;
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishSend = resolve;
      }),
  );
  await fill('#message', 'Pending send');
  await enter();
  await click('#stop-current-task');
  await act(async () => finishSend({ ok: false, error: 'ui.error.sendFailed' }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('发送消息');
});

test('compatibility setting is available without an active task', async () => {
  await mount();
  await click('.settings-button');
  const toggle = container.querySelector<HTMLButtonElement>('#compatibility-enabled')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(container.querySelector('#compatibility-hint')!.textContent).toContain('移除其他扩展');
  await click('#compatibility-enabled');
  expect(send).toHaveBeenCalledWith({
    type: 'remote-compatibility-set-enabled',
    enabled: true,
  });
  state.compatibilityEnabled = true;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  state.connected = false;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(toggle.disabled).toBe(false);
});

test('runtime updates render real tasks, stop/reveal remain wired, and disconnect disables sending', async () => {
  await mount();
  state = {
    ...state,
    task: {
      sessionId: 'task-1',
      phase: 'running',
      tabId: 5,
      tabCount: 2,
      title: '对比两款产品',
      url: 'https://example.com',
    },
  };
  await act(async () => {
    listener({ type: 'remote-updated', state });
  });
  expect(container.querySelector('.live-preview-title')?.textContent).toBe('对比两款产品');
  expect(container.querySelector('.live-preview-status')?.textContent).toContain('连接画面中');
  for (const phase of ['ready', 'paused', 'finished'] as const) {
    state.task!.phase = phase;
    await act(async () => listener({ type: 'remote-updated', state }));
    expect(container.querySelector('.live-preview')?.getAttribute('data-phase')).toBe(phase);
  }
  await click('.preview-view');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-preview-reveal' });
  await click('#stop-task');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-stop' });
  state = {
    ...state,
    task: null,
    chat: [{ role: 'assistant', text: '播放已开始', ts: Date.now() }],
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('.reply-status')).toBeNull();
  expect(container.querySelector('.message-text')?.textContent).toBe('播放已开始');
  state = { ...state, connected: false };
  await act(async () => {
    listener({ type: 'remote-updated', state });
  });
  expect(input().disabled).toBe(true);
  expect(container.querySelector('#stop-task')).toBeNull();
});

test('waiting uses one quiet waiting timer without delay warnings or resending', async () => {
  vi.useFakeTimers();
  state.chat = [{ role: 'user', text: '帮我看一下美股', ts: Date.now(), delivery: 'queued' }];
  await mount();
  expect(container.querySelector('.reply-status')?.textContent).toContain('接通中·0:00');
  expect(container.querySelector('.live-preview')).toBeNull();
  const sent = send.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_001);
  });
  expect(container.querySelector('.reply-status')?.textContent).toContain('接通中');
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  expect(send.mock.calls.length).toBe(sent);
  state.chat.push({ role: 'assistant', text: '收到，正在查询', ts: Date.now(), final: false });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.reply-status')?.textContent).toContain('接通中·2:00');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_001);
  });
  expect(container.querySelector('.reply-status')?.textContent).toContain('接通中');
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  state.chat.push({ role: 'assistant', text: '查询完成', ts: Date.now() });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.reply-status')).toBeNull();
});

test('delivery failure remains visible beside the user message after reopening the panel', async () => {
  state.chat = [
    {
      role: 'user',
      text: 'Check stocks',
      ts: Date.now(),
      delivery: 'failed',
      deliveryError: 'ui.error.chatDeliveryFailed',
    },
  ];
  await mount();
  expect(container.querySelector('.message-delivery')?.textContent).toContain(
    '未能送入 Agent 队列',
  );
  expect(container.querySelector('.reply-status')).toBeNull();
});

test('a new turn waits until a tool starts, then keeps working between tool responses', async () => {
  const now = Date.now();
  state.chat = [
    { role: 'user', text: '上一个任务', ts: now - 3000 },
    {
      role: 'system',
      text: '',
      ts: now - 2000,
      toolRun: {
        status: 'completed',
        startedAt: now - 2000,
        endedAt: now - 1000,
        total: 1,
        failed: 0,
        steps: [
          { id: 'old', number: 1, method: 'snapshot', status: 'success', queuedAt: now - 2000 },
        ],
      },
    },
    { role: 'assistant', text: '已完成', ts: now - 1000, final: true },
    { role: 'user', text: '新的任务', ts: now, delivery: 'queued' },
  ];
  await mount();
  expect(container.querySelector('.reply-status .tool-activity-title')?.textContent).toBe('接通中');
  const run: NonNullable<RemoteState['chat'][number]['toolRun']> = {
    status: 'running',
    startedAt: now,
    total: 1,
    failed: 0,
    steps: [{ id: 'new', number: 1, method: 'snapshot', status: 'queued', queuedAt: now }],
  };
  state.chat.push({ role: 'system', text: '', ts: now, toolRun: run });
  const title = () => [...container.querySelectorAll('.tool-activity-title')].at(-1)?.textContent;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('接通中');
  expect(container.querySelector('.tool-activity-context')).toBeNull();
  run.steps[0]!.status = 'running';
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('正在读取页面');
  run.steps[0]!.status = 'success';
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('正在分析页面内容');
});

test('reply delays still allow steering and accept the eventual answer', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  state.loopActive = true;
  state.chat = [{ role: 'user', text: 'Read pages', ts: start, delivery: 'queued' }];
  await mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(110_000);
  });
  state.chat.push({
    role: 'system',
    text: '',
    ts: Date.now(),
    toolRun: {
      status: 'running',
      total: 1,
      failed: 0,
      startedAt: Date.now(),
      steps: [
        {
          id: 's1',
          number: 1,
          method: 'snapshot',
          status: 'running',
          queuedAt: Date.now(),
          startedAt: Date.now(),
        },
      ],
    },
  });
  await act(async () => listener({ type: 'remote-updated', state }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(121_000);
  });
  expect(container.querySelector('.reply-status')).toBeNull();
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  expect(container.querySelector('.tool-activity-title')?.textContent).toBe('正在读取页面');
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('3:51');
  const step = state.chat[1]!.toolRun!.steps[0]!;
  step.status = 'success';
  step.endedAt = Date.now();
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.tool-activity-title')?.textContent).toBe('正在分析页面内容');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_001);
  });
  expect(container.querySelector('.tool-activity-title')?.textContent).toBe('正在分析页面内容');
  expect(container.querySelector('.reply-status')).toBeNull();
  expect(input().disabled).toBe(false);
  await fill('#message', 'Continue');
  send.mockClear();
  await enter();
  expect(send).toHaveBeenCalledTimes(1);
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
  expect(container.querySelector('#send')!.getAttribute('aria-label')).toBe('停止任务');
  state.loopActive = false;
  state.chat.push({
    role: 'assistant',
    text: 'The late reply arrived',
    ts: Date.now(),
    final: true,
  });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.reply-status')).toBeNull();
  expect(container.textContent).toContain('The late reply arrived');
  expect(input().value).toBe('');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(true);
});

test('header clear stays out of settings and cannot interrupt an active task', async () => {
  state.chat = [{ role: 'assistant', text: 'Keep until finished', ts: Date.now() }];
  state.loopActive = true;
  await mount();
  const clear = () =>
    container.querySelector<HTMLButtonElement>('.sidebar-header .clear-chat-button')!;
  // While a task runs, Stop is the header action and Clear is hidden.
  expect(clear()).toBeNull();
  expect(container.querySelector('#stop-current-task')).not.toBeNull();
  await click('.settings-button');
  expect(container.querySelector('#settings .clear-chat-button')).toBeNull();
  state.loopActive = false;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(clear().disabled).toBe(false);
  state = { ...state, chat: [] };
  await click('.clear-chat-button');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-chat-clear' });
  expect(clear().disabled).toBe(true);
  expect(container.querySelector('#settings')).not.toBeNull();
  expect(container.querySelector('#settings #relay-url')).toBeNull();
  await click('#connection-enabled');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-set-enabled', enabled: false });
});

test('settings show the saved URL without exposing the key and return to chat after saving', async () => {
  await mount();
  await click('.settings-button');
  await click('.connection-manage');
  expect(container.querySelector('#connect')).not.toBeNull();
  // A manual connection opens the manual form directly.
  expect(container.querySelector('.manual-toggle')?.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector<HTMLInputElement>('#relay-url')?.value).toBe(
    'ws://localhost:3802/ext',
  );
  expect(container.querySelector<HTMLInputElement>('#access-key')?.value).toBe('');
  expect(container.querySelector<HTMLInputElement>('#access-key')?.type).toBe('password');
  await fill('#access-key', 'ab'.repeat(32));
  await click('.save-button');
  expect(send).toHaveBeenCalledWith({
    type: 'remote-save',
    relayUrl: 'ws://localhost:3802/ext',
    key: 'ab'.repeat(32),
  });
  expect(container.querySelector('#connect')).toBeNull();
  await click('.settings-button');
  await click('.connection-manage');
  expect(container.querySelector<HTMLInputElement>('#access-key')?.value).toBe('');
});

test('saved English preference localizes the interface and errors without translating chat or restoring the header logo', async () => {
  savedPreferences.uiLanguage = 'en';
  state.chat = [{ role: 'assistant', text: '这条回复保持原文。', ts: Date.now() }];
  state.error = 'ui.error.connectionTaken';
  await mount();
  expect(document.documentElement.lang).toBe('en');
  expect(container.querySelector('.settings-button')?.textContent).toBe('Settings');
  expect(container.querySelector('.sidebar-header img')).toBeNull();
  expect(container.querySelector('.message-text')?.textContent).toBe('这条回复保持原文。');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'This browser instance connected elsewhere; this connection has been replaced',
  );
});

test('language selection updates immediately, persists after reopening, and can return to browser default', async () => {
  await mount();
  await click('.settings-button');
  const select = () => container.querySelector<HTMLSelectElement>('#interface-language')!;
  await act(async () => {
    select().value = 'en';
    select().dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(savedPreferences.uiLanguage).toBe('en');
  expect(document.documentElement.lang).toBe('en');
  expect(container.querySelector('#settings h1')?.textContent).toBe('Settings');
  await act(async () => {
    root.unmount();
  });
  root = createRoot(container);
  await mount();
  expect(container.querySelector('.settings-button')?.textContent).toBe('Settings');
  await click('.settings-button');
  expect(select().value).toBe('en');
  await act(async () => {
    select().value = 'auto';
    select().dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(savedPreferences.uiLanguage).toBe('auto');
});

test('switching language updates saved task notices while preserving Agent replies and owner input', async () => {
  savedPreferences.uiLanguage = 'en';
  const notice = { kind: 'request-failed' as const, code: 'DECISION_TIMEOUT' };
  const original = formatTaskNotice('zh-CN', notice);
  state.chat = [
    { role: 'user', text: '保留我输入的中文', ts: 1 },
    { role: 'assistant', text: original, notice, ts: 2, final: true },
    { role: 'assistant', text: original, ts: 3, final: true },
  ];
  await mount();
  const replies = () =>
    [...container.querySelectorAll('.message.assistant .message-text')].map((el) => el.textContent);
  expect(replies()).toEqual([formatTaskNotice('en', notice), original]);
  await click('.settings-button');
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('#interface-language')!;
    select.value = 'zh-CN';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('.settings-button');
  expect(replies()).toEqual([original, original]);
  expect(container.querySelector('.message.user .message-text')?.textContent).toBe(
    '保留我输入的中文',
  );
  expect(state.chat[1]!.text).toBe(original);
});

test('preview shows only matching frames, retains completed image, and removes Stop after completion', async () => {
  queryTabs.mockResolvedValue([{ id: 99, windowId: 1 } as chrome.tabs.Tab]);
  await mount();
  const preview = {
    targetKey: 'task:3:1',
    sessionId: 'task',
    tabId: 3,
    windowId: 1,
    title: '原来的小红书页面',
    url: 'https://example.com/notes',
    status: 'running',
    availability: 'live',
    canReveal: true,
    canStop: true,
  };
  await act(async () => {
    previewListener({ type: 'preview-state', preview });
    previewListener({
      type: 'preview-frame',
      frame: {
        targetKey: 'task:3:1',
        sequence: 1,
        capturedAt: Date.now(),
        dataUrl: 'data:image/jpeg;base64,YWJj',
      },
    });
  });
  expect(container.querySelector('.live-preview-title')?.textContent).toBe('原来的小红书页面');
  expect(container.querySelector('.composer-field > .live-preview')).not.toBeNull();
  expect(container.querySelector('.live-preview-image')?.getAttribute('src')).toBe(
    'data:image/jpeg;base64,YWJj',
  );
  expect(container.querySelector('#stop-task')).not.toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, status: 'completed', canStop: false, availability: 'paused' },
    }),
  );
  expect(container.querySelector('.live-preview-completed')).not.toBeNull();
  expect(container.querySelector('.live-preview-status')?.textContent).toBe('已完成');
  expect(container.querySelector('#stop-task')).toBeNull();
  expect(container.querySelector('.live-preview-image')?.getAttribute('src')).toBe(
    'data:image/jpeg;base64,YWJj',
  );
  await click('.preview-view');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-preview-reveal' });
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, targetKey: 'task:4:2', tabId: 4, title: '另一个任务标签页' },
    }),
  );
  expect(container.querySelector('.live-preview-image')).toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-frame',
      frame: {
        targetKey: 'task:3:1',
        sequence: 2,
        capturedAt: Date.now(),
        dataUrl: 'data:image/jpeg;base64,YWJj',
      },
    }),
  );
  expect(container.querySelector('.live-preview-image')).toBeNull();
});

test('preview failure retains controls; stopped and interrupted tasks do not show success', async () => {
  queryTabs.mockResolvedValue([{ id: 99, windowId: 1 } as chrome.tabs.Tab]);
  await mount();
  const preview = {
    targetKey: 'task:3:1',
    sessionId: 'task',
    tabId: 3,
    windowId: 1,
    title: 'Task',
    url: 'https://example.com',
    status: 'running',
    availability: 'unavailable',
    canReveal: true,
    canStop: true,
  };
  await act(async () => previewListener({ type: 'preview-state', preview }));
  expect(container.querySelector('.live-preview-placeholder')?.textContent).toContain(
    '暂时无法预览',
  );
  expect(container.querySelector('#stop-task')).not.toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, status: 'blocked', canStop: false, availability: 'paused' },
    }),
  );
  expect(container.querySelector('.live-preview-status')?.textContent).toBe('待继续');
  expect(container.querySelector('.live-preview-completed')).toBeNull();
  expect(container.querySelector('#stop-task')).toBeNull();
  expect(container.querySelector<HTMLButtonElement>('.preview-view')?.disabled).toBe(false);
  for (const status of ['stopped', 'interrupted', 'error']) {
    await act(async () =>
      previewListener({
        type: 'preview-state',
        preview: { ...preview, status, canStop: false, canReveal: false },
      }),
    );
    expect(container.querySelector('.live-preview-completed')).toBeNull();
    expect(container.querySelector('#stop-task')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('.preview-view')?.disabled).toBe(true);
  }
  expect(container.querySelector('.live-preview-status')?.textContent).toBe('操作出错');
  await act(async () => previewListener({ type: 'preview-state', preview: null }));
  expect(container.querySelector('.live-preview')).toBeNull();
});

test('a cleared preview stays hidden despite stale task metadata and late frames', async () => {
  queryTabs.mockResolvedValue([{ id: 99, windowId: 1 } as chrome.tabs.Tab]);
  state.task = {
    sessionId: 'task',
    phase: 'running',
    tabId: 3,
    tabCount: 1,
    title: 'Task',
    url: 'https://example.com',
  };
  await mount();
  const preview = {
    targetKey: 'task:3:1',
    sessionId: 'task',
    tabId: 3,
    windowId: 1,
    title: 'Task',
    url: 'https://example.com',
    status: 'running',
    availability: 'connecting',
    canReveal: true,
    canStop: true,
  };
  await act(async () => previewListener({ type: 'preview-state', preview }));
  expect(container.querySelector('.live-preview-placeholder')?.textContent).toContain(
    '等待页面画面',
  );
  await act(async () => previewListener({ type: 'preview-state', preview: null }));
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('.preview-restore')).toBeNull();
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: false });
  await act(async () => {
    listener({ type: 'remote-updated', state });
    previewListener({
      type: 'preview-frame',
      frame: {
        targetKey: preview.targetKey,
        sequence: 1,
        capturedAt: Date.now(),
        dataUrl: imagePreview,
      },
    });
  });
  expect(container.querySelector('.live-preview')).toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, targetKey: 'next:4:1', sessionId: 'next', tabId: 4 },
    }),
  );
  expect(container.querySelector('.live-preview')?.getAttribute('data-tab-id')).toBe('4');
  expect(container.querySelector('.live-preview-image')).toBeNull();
});

test('closing preview suspends frames without stopping the task and keeps lifecycle controls accurate', async () => {
  queryTabs.mockResolvedValue([{ id: 99, windowId: 1 } as chrome.tabs.Tab]);
  await mount();
  const preview = {
    targetKey: 'task:3:1',
    sessionId: 'task',
    tabId: 3,
    windowId: 1,
    title: 'Current page',
    url: 'https://example.com',
    status: 'running',
    availability: 'live',
    canReveal: true,
    canStop: true,
  };
  await act(async () => previewListener({ type: 'preview-state', preview }));
  send.mockClear();
  await click('.preview-close');
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('.preview-restore')?.textContent).toBe('显示预览');
  expect(container.querySelector('#stop-task')).not.toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: false });
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, tabId: 4, targetKey: 'task:4:2' },
    }),
  );
  expect(container.querySelector('.live-preview')).toBeNull();
  await click('.preview-restore');
  expect(container.querySelector('.live-preview')?.getAttribute('data-tab-id')).toBe('4');
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: true });
  await click('.preview-close');
  await click('#stop-task');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-stop' });
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, status: 'completed', canStop: false, availability: 'paused' },
    }),
  );
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('#stop-task')).toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: { ...preview, sessionId: 'next-task', targetKey: 'next-task:3:1' },
    }),
  );
  expect(container.querySelector('.live-preview')).not.toBeNull();
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: true });
});

test('preview follows this window active tab without losing manual dismissal or task controls', async () => {
  state.loopActive = true;
  await mount();
  const preview = {
    targetKey: 'task:3:1',
    sessionId: 'task',
    tabId: 3,
    windowId: 1,
    title: 'Task page',
    url: 'https://example.com',
    status: 'running',
    availability: 'live',
    canReveal: true,
    canStop: true,
  };
  const activate = async (tabId: number, windowId = 1) => {
    await act(async () => {
      if (windowId === 1) queryTabs.mockResolvedValue([{ id: tabId, windowId } as chrome.tabs.Tab]);
      for (const [handler] of vi.mocked(chrome.tabs.onActivated.addListener).mock.calls)
        handler({ tabId, windowId });
    });
  };
  await act(async () => previewListener({ type: 'preview-state', preview }));
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('.preview-restore')).toBeNull();
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: false });
  expect(container.querySelector('#send')?.getAttribute('aria-label')).toBe('停止任务');
  expect(container.querySelector('#stop-current-task')).not.toBeNull();
  await activate(4);
  expect(container.querySelector('.live-preview')?.getAttribute('data-tab-id')).toBe('3');
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: true });
  await activate(3, 2); // An activation in another Chrome window does not affect this panel.
  expect(container.querySelector('.live-preview')).not.toBeNull();
  await activate(3);
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: false });
  await activate(4);
  await click('.preview-close');
  await activate(3);
  expect(container.querySelector('.preview-restore')).toBeNull();
  await activate(4);
  expect(container.querySelector('.live-preview')).toBeNull();
  expect(container.querySelector('.preview-restore')).not.toBeNull();
  await act(async () =>
    previewListener({
      type: 'preview-state',
      preview: {
        ...preview,
        tabId: 4,
        sessionId: 'next-task',
        targetKey: 'next-task:4:1',
      },
    }),
  );
  expect(container.querySelector('.live-preview')).toBeNull();
  await activate(5);
  expect(container.querySelector('.live-preview')?.getAttribute('data-tab-id')).toBe('4');
  expect(previewPost).toHaveBeenLastCalledWith({ type: 'visibility', visible: true });
});

test('live Agent activity replaces the same line, expires, and yields to local browser actions', async () => {
  vi.useFakeTimers();
  state.loopActive = true;
  state.chat = [{ id: 'task', role: 'user', text: 'Research', ts: Date.now(), delivery: 'queued' }];
  await mount();
  const title = () => container.querySelector('.tool-activity-title')?.textContent;
  const update = () => act(async () => listener({ type: 'remote-updated', state }));
  state.agentActivity = {
    endpointId: 'endpoint',
    taskId: 'task',
    sequence: 1,
    category: 'command',
    detail: 'python3',
    receivedAt: Date.now(),
  };
  await update();
  expect(title()).toBe('执行命令 · python3');
  state.agentActivity = {
    ...state.agentActivity,
    sequence: 2,
    category: 'read',
    detail: undefined,
  };
  await update();
  expect(title()).toBe('读取文件');
  expect(container.querySelectorAll('.tool-activity')).toHaveLength(1);
  expect(container.querySelector('.tool-activity-context')).toBeNull();
  expect(container.textContent).not.toContain('python3');
  state.chat.push({
    role: 'system',
    text: '',
    ts: Date.now(),
    toolRun: {
      status: 'running',
      startedAt: Date.now(),
      total: 1,
      failed: 0,
      steps: [
        { id: 'scroll', number: 1, method: 'scroll', status: 'running', queuedAt: Date.now() },
      ],
    },
  });
  await update();
  expect(title()).toBe('正在滚动查看更多内容');
  state.chat[1]!.toolRun!.steps[0]!.status = 'success';
  await update();
  expect(title()).toBe('读取文件');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(title()).toBe('正在分析滚动后的页面');
  state.agentActivity = { ...state.agentActivity, taskId: 'different', receivedAt: Date.now() };
  await update();
  expect(title()).toBe('正在分析滚动后的页面');
  state.chat[1]!.toolRun!.status = 'completed';
  state.chat[1]!.toolRun!.endedAt = Date.now();
  state.chat.push({ role: 'assistant', text: 'Done', ts: Date.now(), final: true });
  await update();
  expect(title()).toBeUndefined();
  expect(container.querySelector('.tool-activity-time')?.textContent).toBe('用时 0:31');
});

test('a quiet Agent after a real activity never returns to Connecting, including a cleared or stale status', async () => {
  vi.useFakeTimers();
  const now = Date.now();
  state.loopActive = true;
  state.chat = [{ id: 'task', role: 'user', text: 'Hello', ts: now, delivery: 'queued' }];
  await mount();
  const title = () => container.querySelector('.tool-activity-title')?.textContent;
  expect(title()).toBe('接通中');
  state.agentActivity = {
    endpointId: 'endpoint',
    taskId: 'task',
    sequence: 1,
    category: 'read',
    receivedAt: now,
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('读取文件');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(title()).toBe('等待 Agent 回复');
  state.agentActivity = {
    ...state.agentActivity,
    category: 'idle',
    sequence: 2,
    receivedAt: Date.now(),
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('等待 Agent 回复');
  state.chat.push({
    id: 'other-task',
    role: 'user',
    text: 'Another question',
    ts: Date.now(),
    delivery: 'queued',
  });
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(title()).toBe('接通中');
});

test('image picker previews multiple images and sends them with text and local-only thumbnails', async () => {
  await mount();
  await addAttachments([imageFile('one.png'), imageFile('two.png')]);
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(2);
  expect(container.querySelector<HTMLInputElement>('#attachment-upload')!.value).toBe('');
  await fill('#message', 'Compare these images');
  send.mockClear();
  await enter();
  expect(send).toHaveBeenCalledTimes(1);
  const request = send.mock.calls[0]![0];
  expect(request.message.content.map((part: { type: string }) => part.type)).toEqual([
    'text',
    'image',
    'image',
  ]);
  expect(request.message.content[1]).toMatchObject({ name: 'one.png', data: 'aW1hZ2U=' });
  expect(Object.values(request.imagePreviews)).toEqual([imagePreview, imagePreview]);
  expect(request.message.content[1]).not.toHaveProperty('preview');
  expect(container.querySelector('.draft-attachments')).toBeNull();
  expect(input().value).toBe('');
});

test('paste and drop add images, removal excludes the image, and image-only send supplies a compatible prompt', async () => {
  await mount();
  await addAttachments([imageFile('pasted.png')], 'paste');
  await addAttachments([imageFile('dropped.png')], 'drop');
  await click('.attachment-item-remove');
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
  expect(container.querySelector('.draft-attachments img')?.getAttribute('alt')).toBe(
    'dropped.png',
  );
  send.mockClear();
  await enter();
  expect(send.mock.calls[0]![0].message.content).toEqual([
    { type: 'text', text: '请查看附带的图片。' },
    expect.objectContaining({ type: 'image', name: 'dropped.png' }),
  ]);
});

test('image send failures keep the draft and images, and successful retries clear only submitted images', async () => {
  await mount();
  await addAttachments([imageFile('first.png')]);
  await fill('#message', 'First description');
  send.mockResolvedValueOnce({ ok: false, error: 'ui.error.sendFailed' });
  await enter();
  expect(input().value).toBe('First description');
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
  let resolveSend!: (value: unknown) => void;
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSend = resolve;
      }),
  );
  await enter();
  await addAttachments([imageFile('next.png')]);
  await fill('#message', 'Next description');
  await act(async () => resolveSend({ ok: true, value: state }));
  expect(input().value).toBe('Next description');
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
  expect(container.querySelector('.draft-attachments img')?.getAttribute('alt')).toBe('next.png');
});

test('pending image reads block sending and overlapping additions cannot exceed the attachment limit', async () => {
  await mount();
  let finish!: (image: Awaited<ReturnType<typeof readAttachmentFile>>) => void;
  vi.mocked(readAttachmentFile).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await addAttachments([imageFile('slow.png')]);
  await fill('#message', 'Wait for the image');
  send.mockClear();
  await enter();
  expect(send).not.toHaveBeenCalled();
  expect(container.querySelector('[role=status]')?.textContent).toBeTruthy();
  await addAttachments(
    Array.from({ length: 8 }, (_, i) => imageFile(`extra-${i}.png`)),
    'paste',
  );
  await act(async () =>
    finish({
      attachment: {
        id: 'slow',
        type: 'image',
        name: 'slow.png',
        mimeType: 'image/png',
        bytes: 5,
        data: 'aW1hZ2U=',
      },
      preview: imagePreview,
    }),
  );
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
  expect(container.querySelector('.attachment-error')?.textContent).toContain('最多 8 个附件');
  expect(container.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
});

test('empty, oversized and unreadable files leave existing attachments intact', async () => {
  await mount();
  await addAttachments([imageFile('keep.png')]);
  await addAttachments([new File([], 'empty.pdf', { type: 'application/pdf' })]);
  expect(container.querySelector('.attachment-error')?.textContent).toContain('空文件');
  const large = imageFile('large.png');
  Object.defineProperty(large, 'size', { value: 5_250_000 });
  await addAttachments([large]);
  expect(container.querySelector('.attachment-error')?.textContent).toContain('5.25 MB');
  vi.mocked(readAttachmentFile).mockRejectedValueOnce(new Error('ui.error.imageReadFailed'));
  await addAttachments([imageFile('broken.png')]);
  expect(container.querySelector('.attachment-error')?.textContent).toContain('图片无法读取');
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
});

test('offline uploads are disabled, plain text paste is untouched, and saved images render their thumbnails', async () => {
  state.connected = false;
  state.chat = [
    {
      role: 'user',
      text: 'A saved photo',
      ts: 1,
      attachments: [
        {
          id: 'saved',
          type: 'image',
          name: 'saved.png',
          mimeType: 'image/png',
          bytes: 5,
          preview: imagePreview,
        },
      ],
    },
  ];
  await mount();
  expect(container.querySelector<HTMLButtonElement>('.attach-button')!.disabled).toBe(true);
  await addAttachments([imageFile()], 'paste');
  expect(readAttachmentFile).not.toHaveBeenCalled();
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [] } });
  input().dispatchEvent(paste);
  expect(paste.defaultPrevented).toBe(false);
  expect(container.querySelector('.message-attachments img')?.getAttribute('src')).toBe(
    imagePreview,
  );
});

test('mixed attachment icons expose filenames on hover, preserve order, and send only image previews', async () => {
  await mount();
  expect(container.querySelector('#attachment-upload')!.hasAttribute('accept')).toBe(false);
  await addAttachments([
    imageFile('photo.png'),
    new File(['12345'], 'report.pdf', { type: 'application/pdf' }),
  ]);
  await addAttachments([new File(['12345'], 'budget.xlsx')], 'drop');
  expect(container.querySelectorAll('.draft-attachments img')).toHaveLength(1);
  expect(container.querySelectorAll('.draft-attachments .file-attachment')).toHaveLength(2);
  expect(container.querySelector('.draft-attachments')?.textContent).not.toContain('report.pdf');
  expect(
    container.querySelector('.draft-attachments .file-attachment')?.getAttribute('title'),
  ).toBe('report.pdf · 5 B');
  expect(container.querySelector('.draft-attachments .file-attachment-info')).toBeNull();
  send.mockClear();
  await enter();
  const request = send.mock.calls[0]![0];
  expect(request.message.content.map((part: { type: string }) => part.type)).toEqual([
    'text',
    'image',
    'file',
    'file',
  ]);
  expect(request.message.content[0].text).toBe('请查看附带的文件。');
  expect(request.message.content[2]).toMatchObject({
    name: 'report.pdf',
    mimeType: 'application/pdf',
    data: 'aW1hZ2U=',
  });
  expect(Object.values(request.imagePreviews)).toEqual([imagePreview]);
  expect(container.querySelector('.draft-attachments')).toBeNull();
});

test('file-only attachments can be removed, retained after failure and sent without a description', async () => {
  await mount();
  await addAttachments(
    [
      new File(['12345'], 'remove.txt', { type: 'text/plain' }),
      new File(['12345'], 'keep.zip', { type: 'application/zip' }),
    ],
    'paste',
  );
  await click('.attachment-item-remove');
  expect(container.querySelector('.draft-attachments [title="remove.txt"]')).toBeNull();
  send.mockResolvedValueOnce({ ok: false, error: 'ui.error.sendFailed' });
  await enter();
  expect(
    container.querySelector('.draft-attachments .file-attachment')?.getAttribute('title'),
  ).toBe('keep.zip · 5 B');
  send.mockClear();
  await enter();
  expect(send.mock.calls[0]![0].message.content).toEqual([
    { type: 'text', text: '请查看附带的文件。' },
    expect.objectContaining({ type: 'file', name: 'keep.zip' }),
  ]);
  expect(send.mock.calls[0]![0].imagePreviews).toEqual({});
});

test('history renders file metadata next to image previews without binary data', async () => {
  state.chat = [
    {
      role: 'user',
      text: 'Files',
      ts: 1,
      attachments: [
        { id: 'f1', type: 'file', name: 'notes.txt', mimeType: 'text/plain', bytes: 1234 },
        {
          id: 'i1',
          type: 'image',
          name: 'photo.png',
          mimeType: 'image/png',
          bytes: 5,
          preview: imagePreview,
        },
      ],
    },
  ];
  await mount();
  expect(container.querySelector('.message-attachments .file-attachment-name')?.textContent).toBe(
    'notes.txt',
  );
  expect(container.querySelector('.message-attachments .file-attachment-size')?.textContent).toBe(
    '1.2 KB',
  );
  expect(container.querySelectorAll('.message-attachments img')).toHaveLength(1);
});

const workspaceConnected = (): NonNullable<RemoteState['workspace']> => ({
  baseUrl: 'https://ws.example',
  auth: 'signed-in',
  agents: [
    { id: 'ag1', name: 'Max', authorized: true },
    { id: 'ag2', name: 'Ada', authorized: false },
  ],
  connection: { agentMemberId: 'ag1', agentName: 'Max', browserName: 'Chrome', phase: 'connected' },
});

test('signed out: focused connect view with one primary sign-in and a hidden manual form', async () => {
  state = { ...state, configured: false, connected: false, relayUrl: '' };
  state.workspace = { baseUrl: 'https://ws.example', auth: 'signed-out' };
  await mount();
  expect(container.querySelector('#settings')).toBeNull();
  expect(container.querySelector('#connect h1')?.textContent).toBe('连接你的 Agent');
  const primary = container.querySelectorAll('#connect .btn-primary');
  expect(primary).toHaveLength(1);
  expect(primary[0]!.textContent).toBe('登录 OpenMax Workspace');
  expect(container.querySelector('#relay-url')).toBeNull();
  expect(container.querySelector('#workspace-url')).toBeNull();
  send.mockClear();
  await click('#connect .btn-primary');
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-sign-in' });
  await click('.manual-toggle');
  expect(container.querySelector('#relay-url')).not.toBeNull();
  // Release build: the Workspace address is baked in, never editable.
  expect(container.querySelector('#workspace-url')).toBeNull();
  expect(container.querySelector('#workspace-env')).toBeNull();
  expect(container.querySelector('#connect')?.textContent).not.toContain('Workspace 地址');
  // Settings stays reachable and only summarizes the connection.
  await click('.settings-button');
  expect(container.querySelector('#settings .connection-summary')?.textContent).toContain('未连接');
  await click('.connection-manage');
  expect(container.querySelector('#connect')).not.toBeNull();
});

test('workspace env picker appears only when the build configures more than one env', async () => {
  state = { ...state, configured: false, connected: false, relayUrl: '' };
  state.workspace = { baseUrl: 'https://cws-int.coco.xyz', auth: 'signed-out' };
  vi.stubGlobal(
    '__WORKSPACE_ENVS__',
    JSON.stringify([{ name: 'INT', url: 'https://cws-int.coco.xyz' }]),
  );
  await mount();
  await click('.manual-toggle');
  expect(container.querySelector('#workspace-env')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  vi.stubGlobal(
    '__WORKSPACE_ENVS__',
    JSON.stringify([
      { name: 'INT', url: 'https://cws-int.coco.xyz' },
      { name: 'dev', url: 'https://cws-dev.example' },
    ]),
  );
  await mount();
  await click('.manual-toggle');
  const select = container.querySelector<HTMLSelectElement>('#workspace-env');
  expect([...select!.options].map((o) => o.textContent)).toEqual(['INT', 'dev']);
  expect(select!.value).toBe('https://cws-int.coco.xyz');
  expect(container.querySelector('#workspace-url')).toBeNull();
  send.mockClear();
  await act(async () => {
    select!.value = 'https://cws-dev.example';
    select!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(send).toHaveBeenLastCalledWith({
    type: 'workspace-set-url',
    url: 'https://cws-dev.example',
  });
});

test('agent picker: avatar rows with status chips, whole row selects, confirm then name', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    baseUrl: 'https://ws.example',
    auth: 'signed-in',
    agents: [
      { id: 'ag1', name: 'max', authorized: true, avatarUrl: 'https://ws.example/a.png' },
      { id: 'ag2', name: 'ada', authorized: false },
    ],
  };
  await mount();
  const rows = [...container.querySelectorAll<HTMLButtonElement>('.workspace-agent')];
  expect(rows.map((row) => row.querySelector('.agent-row-name')?.textContent)).toEqual([
    'max',
    'ada',
  ]);
  expect(rows[0]!.querySelector('img')?.getAttribute('src')).toBe('https://ws.example/a.png');
  expect(rows[1]!.querySelector('.agent-avatar')?.textContent).toBe('A');
  expect(rows.map((row) => row.querySelector('.agent-chip')?.textContent)).toEqual([
    '已授权',
    '需确认',
  ]);
  expect(container.querySelector('.connect-heading p')?.textContent).toBe(
    '首次连接的 Agent 需确认授权。',
  );
  await act(async () => rows[1]!.click());
  expect(container.querySelector('.capability-list')).not.toBeNull();
  await click('#connect .btn-primary');
  send.mockClear();
  await click('#connect button[type="submit"]');
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'workspace-connect', agentMemberId: 'ag2', confirm: true }),
  );
});

test('agent list error is one line with Retry; loading shows skeleton rows', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = { baseUrl: 'https://ws.example', auth: 'signed-in', busy: 'agents' };
  await mount();
  expect(container.querySelectorAll('.agent-row.is-skeleton')).toHaveLength(3);
  state = {
    ...state,
    workspace: {
      baseUrl: 'https://ws.example',
      auth: 'signed-in',
      error: 'ui.error.workspaceUnreachable',
    },
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.workspace-error')?.textContent).toBe(
    '无法连接 Workspace，请稍后重试。重试',
  );
  send.mockClear();
  await click('.workspace-error .link-button');
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-agents' });
});

test('preparing shows the chosen Agent with a spinner, then returns to chat once connected', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    ...workspaceConnected(),
    connection: { ...workspaceConnected().connection!, phase: 'preparing' },
  };
  await mount();
  expect(container.querySelector('#connect .agent-row .loading')).not.toBeNull();
  expect(container.querySelector('#connect .agent-row')?.textContent).toContain('正在准备…');
  expect(container.querySelector('#connect .btn-primary')).toBeNull();
  state = { ...state, configured: true, connected: true, workspace: workspaceConnected() };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('#connect')).toBeNull();
  expect(container.querySelector('.chat-panel')).not.toBeNull();
});

test('logging out from the chat returns to the sign-in view', async () => {
  state = { ...state, configured: true, connected: true, workspace: workspaceConnected() };
  await mount();
  expect(container.querySelector('.chat-panel')).not.toBeNull();
  state = {
    ...state,
    configured: false,
    connected: false,
    relayUrl: '',
    workspace: { baseUrl: 'https://ws.example', auth: 'signed-out' },
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('#connect')).not.toBeNull();
  expect(container.querySelector('.chat-panel')).toBeNull();
});

test('agent picker: offline Agents are greyed out, unselectable and hinted; no status from old servers', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    baseUrl: 'https://ws.example',
    auth: 'signed-in',
    agents: [
      { id: 'ag1', name: 'max', authorized: true, status: 'online' },
      { id: 'ag2', name: 'peter', authorized: true, status: 'offline' },
      { id: 'ag3', name: 'old', authorized: true },
      { id: 'ag4', name: 'unk', authorized: true, status: 'unknown' },
    ],
  };
  await mount();
  const rows = [...container.querySelectorAll<HTMLButtonElement>('.workspace-agent')];
  expect(rows.map((row) => row.disabled)).toEqual([false, true, false, false]);
  expect(rows.map((row) => row.classList.contains('is-offline'))).toEqual([
    false,
    true,
    false,
    false,
  ]);
  expect(rows[3]!.querySelector('.presence-dot.is-unknown')?.getAttribute('aria-label')).toBe(
    '状态未知',
  );
  expect(rows[3]!.querySelector('.agent-offline-hint')).toBeNull();
  expect(rows[0]!.querySelector('.presence-dot.is-online')?.getAttribute('aria-label')).toBe(
    '在线',
  );
  expect(rows[1]!.querySelector('.agent-offline-hint')?.textContent).toBe('离线，无法连接');
  expect(rows[2]!.querySelector('.presence-dot')).toBeNull();
  expect(rows[2]!.querySelector('.agent-offline-hint')).toBeNull();
  await act(async () => rows[1]!.click());
  expect(container.querySelector('#workspace-browser-name')).toBeNull();
  await act(async () => rows[2]!.click());
  expect(container.querySelector('#workspace-browser-name')).not.toBeNull();
});

test('agent offline error shows on the picker', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    baseUrl: 'https://ws.example',
    auth: 'signed-in',
    agents: [{ id: 'ag1', name: 'max', authorized: true, status: 'offline' }],
    error: 'ui.error.workspaceAgentOffline',
  };
  await mount();
  expect(container.querySelector('.workspace-error')?.textContent).toContain(
    'Agent 离线，无法连接',
  );
  expect(container.querySelector('.workspace-agent')).not.toBeNull();
});

test('agent status unavailable: picker stays with the message and a Retry', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    baseUrl: 'https://ws.example',
    auth: 'signed-in',
    agents: [{ id: 'ag1', name: 'max', authorized: true, status: 'unknown' }],
    error: 'ui.error.workspaceAgentStatusUnavailable',
  };
  await mount();
  expect(container.querySelector('.workspace-error')?.textContent).toBe(
    '暂时无法确认 Agent 状态，请稍后重试重试',
  );
  expect(container.querySelectorAll('.workspace-agent')).toHaveLength(1);
  send.mockClear();
  await click('.workspace-error .link-button');
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-agents' });
});

test('preparing offers Cancel, which sends workspace-cancel', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    ...workspaceConnected(),
    connection: { ...workspaceConnected().connection!, phase: 'preparing' },
  };
  await mount();
  const cancel = container.querySelector<HTMLButtonElement>('#connect .workspace-cancel');
  expect(cancel?.textContent).toBe('取消');
  send.mockClear();
  await act(async () => cancel!.click());
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-cancel' });
});

test('prepare timeout: failure with Retry and Back (to the picker)', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    ...workspaceConnected(),
    connection: {
      ...workspaceConnected().connection!,
      phase: 'failed',
      error: 'ui.error.workspacePrepareTimeout',
    },
  };
  await mount();
  const banner = container.querySelector('.workspace-banner')!;
  expect(banner.textContent).toContain('准备超时');
  const buttons = [...banner.querySelectorAll('button')];
  expect(buttons.map((b) => b.textContent)).toEqual(['重试', '返回']);
  send.mockClear();
  await act(async () => buttons[0]!.click());
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-reconnect' });
  await act(async () => buttons[1]!.click());
  // The failed Agent stays retryable from the picker.
  expect(
    [...container.querySelectorAll('.workspace-agent .agent-row-name')].map((el) => el.textContent),
  ).toEqual(['Max', 'Ada']);
});

test('failed → Switch Agent: refreshed list keeps the failed Agent, Back returns, Log out offered', async () => {
  state = { ...state, configured: false, connected: false };
  const failed = (agents: { id: string; name: string; authorized: boolean }[]) => ({
    baseUrl: 'https://ws.example',
    auth: 'signed-in' as const,
    agents,
    connection: {
      agentMemberId: 'p1',
      agentName: 'peter001',
      browserName: 'Chrome',
      phase: 'failed' as const,
      error: 'ui.error.workspaceRevoked',
    },
  });
  state.workspace = failed([{ id: 'p1', name: 'peter001', authorized: true }]);
  await mount();
  send.mockClear();
  const switchButton = [
    ...container.querySelectorAll<HTMLButtonElement>('.workspace-banner button'),
  ].find((b) => b.textContent === '切换 Agent')!;
  await act(async () => switchButton.click());
  expect(container.querySelector('#connect h1')?.textContent).toBe('切换 Agent');
  // Opening the page refreshes the list even though one is cached.
  expect(send).toHaveBeenCalledWith({ type: 'workspace-agents' });
  expect(
    [...container.querySelectorAll('.workspace-agent .agent-row-name')].map((el) => el.textContent),
  ).toEqual(['peter001']);
  expect(container.querySelector('#connect .connect-signout')?.textContent).toBe('退出登录');
  await click('#connect .workspace-back');
  expect(container.querySelector('#connect h1')).toBeNull();
  expect(container.querySelector('.workspace-banner')?.textContent).toContain('peter001');
  // Truly empty: explains why, still offers Back and Log out.
  state = { ...state, workspace: failed([]) };
  await act(async () => listener({ type: 'remote-updated', state }));
  const again = [...container.querySelectorAll<HTMLButtonElement>('.workspace-banner button')].find(
    (b) => b.textContent === '切换 Agent',
  )!;
  await act(async () => again.click());
  expect(container.querySelector('#connect .connect-note')?.textContent).toBe(
    '没有可连接的 Agent：只显示你是 owner 的 Agent。',
  );
  expect(container.querySelector('#connect .workspace-back')?.textContent).toBe('返回');
  send.mockClear();
  await click('#connect .connect-signout');
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-sign-out' });
});

test('connected: compact header chip opens a menu with switch, sign-out and a confirmed revoke', async () => {
  state.workspace = workspaceConnected();
  await mount();
  const chip = () => container.querySelector<HTMLButtonElement>('.connection-chip')!;
  expect(chip().textContent).toContain('Max');
  expect(chip().classList.contains('is-connected')).toBe(true);
  expect(container.querySelector('.chat-panel')).not.toBeNull();
  await act(async () => chip().click());
  const items = [...container.querySelectorAll('.connection-menu [role="menuitem"]')];
  expect(items.map((el) => el.textContent)).toEqual([
    '切换 Agent',
    '退出登录',
    '断开连接',
    '断开并注销此浏览器',
  ]);
  send.mockClear();
  await click('.connection-menu .workspace-disconnect');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-set-enabled', enabled: false });
  await act(async () => chip().click());
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  send.mockClear();
  await click('.connection-menu .workspace-revoke');
  expect(confirm).toHaveBeenCalled();
  expect(send).not.toHaveBeenCalledWith({ type: 'workspace-revoke' });
  confirm.mockReturnValue(true);
  await act(async () => chip().click());
  await click('.connection-menu .workspace-revoke');
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-revoke' });
  confirm.mockRestore();
  // Switch opens the picker without the connected Agent.
  await act(async () => chip().click());
  await click('.connection-menu [role="menuitem"]');
  expect(container.querySelector('#connect h1')?.textContent).toBe('切换 Agent');
  expect(
    [...container.querySelectorAll('.workspace-agent .agent-row-name')].map((el) => el.textContent),
  ).toEqual(['Ada']);
  await click('.settings-button');
  expect(container.querySelector('.chat-panel')).not.toBeNull();
});

const CONNECTION_ID = '6f62aefa-1234-4abc-8def-0123456789ab';
const workspaceWithId = (): NonNullable<RemoteState['workspace']> => ({
  ...workspaceConnected(),
  connection: { ...workspaceConnected().connection!, connectionId: CONNECTION_ID },
});

test('connected menu shows "name · short id" and renames this browser', async () => {
  state.workspace = workspaceWithId();
  await mount();
  const chip = () => container.querySelector<HTMLButtonElement>('.connection-chip')!;
  await act(async () => chip().click());
  expect(container.querySelector('.connection-menu-browser')?.textContent).toBe(
    'Chrome · 6f62aefa',
  );
  expect(container.querySelector('.connection-menu-browser')?.getAttribute('title')).toBe(
    CONNECTION_ID,
  );
  expect(
    [...container.querySelectorAll('.connection-menu [role="menuitem"]')].map(
      (el) => el.textContent,
    ),
  ).toEqual(['重命名这个浏览器', '切换 Agent', '退出登录', '断开连接', '断开并注销此浏览器']);
  await click('.connection-menu .workspace-rename');
  // The form replaces the menu items, pre-filled with the current name.
  expect(container.querySelector('.connection-menu [role="menuitem"]')).toBeNull();
  const field = () => container.querySelector<HTMLInputElement>('#workspace-rename-input')!;
  const save = () => container.querySelector<HTMLButtonElement>('.workspace-rename-save')!;
  expect(field().value).toBe('Chrome');
  expect(container.querySelector('.connection-rename .settings-hint')?.textContent).toBe(
    'Max 看到的连接名称是「名称 · 连接号前 8 位」。',
  );
  await fill('#workspace-rename-input', '   ');
  expect(save().disabled).toBe(true);
  await fill('#workspace-rename-input', ' Mac mini · 工作 ');
  expect(save().disabled).toBe(false);
  send.mockClear();
  await click('.workspace-rename-save');
  expect(send).toHaveBeenLastCalledWith({
    type: 'workspace-rename',
    browserName: 'Mac mini · 工作',
  });
  expect(container.querySelector('.connection-menu')).toBeNull();
  // Cancel returns to the menu items without sending anything.
  await act(async () => chip().click());
  await click('.connection-menu .workspace-rename');
  send.mockClear();
  await click('.workspace-rename-cancel');
  expect(send).not.toHaveBeenCalled();
  expect(container.querySelector('.connection-menu .workspace-rename')).not.toBeNull();
});

test('a failed rename keeps the form open and shows the reason', async () => {
  state.workspace = workspaceWithId();
  await mount();
  await act(async () => container.querySelector<HTMLButtonElement>('.connection-chip')!.click());
  await click('.connection-menu .workspace-rename');
  await fill('#workspace-rename-input', 'Mac mini');
  send.mockImplementationOnce(async () => ({ ok: false, error: 'ui.error.workspaceRevoked' }));
  await click('.workspace-rename-save');
  expect(container.querySelector('#error')?.textContent).toBe('该连接已被撤销');
  expect(container.querySelector<HTMLInputElement>('#workspace-rename-input')?.value).toBe(
    'Mac mini',
  );
  // Submitting the unchanged name just closes the form.
  await fill('#workspace-rename-input', 'Chrome');
  send.mockClear();
  await click('.workspace-rename-save');
  expect(send).not.toHaveBeenCalled();
  expect(container.querySelector('.connection-menu')).toBeNull();
});

test('rename is not offered while preparing, signed out, or before Workspace assigned an id', async () => {
  const menuItems = () =>
    [...container.querySelectorAll('.connection-menu [role="menuitem"]')].map(
      (el) => el.textContent,
    );
  state.workspace = workspaceConnected();
  await mount();
  await act(async () => container.querySelector<HTMLButtonElement>('.connection-chip')!.click());
  expect(menuItems()).not.toContain('重命名这个浏览器');
  // Only the name is shown when there is no id yet.
  expect(container.querySelector('.connection-menu-browser')?.textContent).toBe('Chrome');
  state = {
    ...state,
    workspace: { ...workspaceWithId(), auth: 'expired' },
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(menuItems()).not.toContain('重命名这个浏览器');
  state = {
    ...state,
    workspace: {
      ...workspaceWithId(),
      connection: { ...workspaceWithId().connection!, phase: 'preparing' },
    },
  };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(menuItems()).not.toContain('重命名这个浏览器');
});

test('the platform hint shows under "name · short id" in the menu and summary', async () => {
  state.workspace = workspaceWithId();
  state.platformLabel = 'macOS · arm64 · Chrome 142';
  await mount();
  await act(async () => container.querySelector<HTMLButtonElement>('.connection-chip')!.click());
  expect(container.querySelector('.connection-menu .connection-platform')?.textContent).toBe(
    'macOS · arm64 · Chrome 142',
  );
  await act(async () => container.querySelector<HTMLButtonElement>('.connection-chip')!.click());
  await click('.settings-button');
  await click('.connection-manage');
  expect(
    container.querySelector('#connect .agent-row.is-static .connection-platform')?.textContent,
  ).toBe('macOS · arm64 · Chrome 142');
  // Absent hint: no empty line.
  state = { ...state, platformLabel: undefined };
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('.connection-platform')).toBeNull();
});

test('connected summary on the connect page shows "name · short id"', async () => {
  state.workspace = workspaceWithId();
  await mount();
  await click('.settings-button');
  await click('.connection-manage');
  const small = container.querySelector('#connect .agent-row.is-static .connection-browser');
  expect(small?.textContent).toBe('Chrome · 6f62aefa');
});

test('first connect asks for a distinguishing name, pre-filled with the default and skippable', async () => {
  state = { ...state, configured: false, connected: false };
  state.workspace = {
    baseUrl: 'https://ws.example',
    auth: 'signed-in',
    agents: [{ id: 'ag1', name: 'Max', authorized: true }],
  };
  await mount();
  await click('.workspace-agent');
  const field = container.querySelector<HTMLInputElement>('#workspace-browser-name')!;
  expect(field.value).toBe(defaultBrowserName());
  expect(field.placeholder).toBe('例如：Mac mini · 工作');
  expect(document.activeElement).toBe(field);
  expect(container.querySelector('#connect .settings-hint')?.textContent).toContain(
    '多个 Chrome 档案',
  );
  expect(container.querySelector('#connect .settings-hint')?.textContent).toContain(
    '之后在连接菜单中重命名',
  );
  // Keeping the default is one click on Connect.
  send.mockClear();
  await click('#connect button[type="submit"]');
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'workspace-connect', browserName: defaultBrowserName() }),
  );
});

test('failed: inline banner with Reconnect primary and Switch Agent secondary', async () => {
  state.connected = false;
  state.workspace = {
    ...workspaceConnected(),
    connection: {
      ...workspaceConnected().connection!,
      phase: 'key-rejected',
      error: 'ui.error.workspaceKeyRevoked',
    },
  };
  await mount();
  const banner = () => container.querySelector('.chat-panel .workspace-banner')!;
  expect(banner().textContent).toContain('连接 Key 已被撤销或过期');
  expect(container.querySelector('.offline-notice')).toBeNull();
  const buttons = [...banner().querySelectorAll('button')];
  expect(buttons.map((b) => [b.textContent, b.classList.contains('btn-primary')])).toEqual([
    ['重新连接', true],
    ['切换 Agent', false],
  ]);
  send.mockClear();
  await act(async () => buttons[0]!.click());
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace-reconnect' });
  await act(async () => buttons[1]!.click());
  expect(container.querySelector('#connect h1')?.textContent).toBe('切换 Agent');
});

test('settings: grouped rows with short hints, info toggles long text, sub-pages for site access and diagnostics', async () => {
  state.workspace = workspaceConnected();
  await mount();
  await click('.settings-button');
  expect(
    [...container.querySelectorAll('#settings .settings-group > h2')].map((el) => el.textContent),
  ).toEqual(['连接', '站点权限', '偏好设置', '高级']);
  expect(container.querySelector('.connection-manage')?.textContent).toContain('Max');
  expect(container.querySelector('#compatibility-hint')?.textContent).toBe(
    '任务中可移除其他扩展的页面元素',
  );
  expect(container.querySelector('.settings-item-more')).toBeNull();
  await click('.settings-info');
  expect(container.querySelector('.settings-item-more')?.textContent).toContain('任务标签页');
  // Site access lives on its own page; behavior is unchanged there.
  expect(container.querySelector('.site-access-add')).toBeNull();
  await click('.site-access-link');
  expect(container.querySelector('#settings h1')?.textContent).toBe('站点权限');
  expect(container.querySelector('.site-access-add')).not.toBeNull();
  await click('.settings-back');
  await click('.detailed-link');
  expect(container.querySelector('#settings h1')?.textContent).toBe('详细本地诊断');
  expect(container.querySelector('#detailed-enabled')).not.toBeNull();
  await click('.settings-back');
  expect(container.querySelector('#diagnostics-enabled')).not.toBeNull();
});

test('running task header: Stop is prominent, Clear hidden, Settings icon-only, pill keeps the name', async () => {
  state.workspace = workspaceConnected();
  state.loopActive = true;
  await mount();
  const tools = [...container.querySelectorAll('.header-tools > button')];
  expect(tools.map((b) => b.id || b.className.split(' ').pop())).toEqual([
    'pause-agent',
    'stop-current-task',
    'is-icon',
  ]);
  expect(container.querySelector('#stop-current-task')?.classList.contains('header-stop')).toBe(
    true,
  );
  expect(container.querySelector('.settings-button')?.getAttribute('title')).toBe('设置');
  expect(container.querySelector('.connection-chip-name')?.textContent).toBe('Max');
  state.loopActive = false;
  await act(async () => listener({ type: 'remote-updated', state }));
  expect(container.querySelector('#stop-current-task')).toBeNull();
  expect(container.querySelector('.clear-chat-button')?.getAttribute('aria-label')).toBe(
    '清空对话',
  );
});

test('header Pause toggles paused state and shows the paused notice', async () => {
  state.workspace = workspaceConnected();
  await mount();
  expect(container.querySelector('.paused-notice')).toBeNull();
  await click('#pause-agent');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-set-paused', paused: true });
});

test('paused state shows the notice and Resume', async () => {
  state = { ...state, workspace: workspaceConnected(), paused: true };
  await mount();
  expect(container.querySelector('.paused-notice')).not.toBeNull();
  expect(container.querySelector('#pause-agent')?.getAttribute('aria-pressed')).toBe('true');
  await click('#pause-agent');
  expect(send).toHaveBeenLastCalledWith({ type: 'remote-set-paused', paused: false });
});

test('paused: send error folds into the single paused notice, Pause is icon-only', async () => {
  state = {
    ...state,
    workspace: workspaceConnected(),
    paused: true,
    error: 'ui.error.browserPausedError',
  };
  await mount();
  expect(container.querySelectorAll('.paused-notice')).toHaveLength(1);
  expect(container.querySelector('.paused-notice')?.classList.contains('is-attention')).toBe(true);
  expect(container.querySelector('#error')).toBeNull();
  const btn = container.querySelector('#pause-agent');
  expect(btn?.querySelector('svg')).not.toBeNull();
  expect(btn?.getAttribute('aria-label')).toBe('恢复接收');
});
