import { afterEach, expect, test, vi } from 'vitest';
import { clickCopy } from '../../utils/automation/injected-functions';

const watchClipboardWrite = (0, eval)(`(${clickCopy})`) as (
  this: HTMLButtonElement,
) => (read: boolean) => Promise<string | null>;

function prepare() {
  const target = document.createElement('button');
  document.body.append(target);
  const original = vi.fn(async (_text: string) => {});
  const clipboard = { writeText: original };
  vi.stubGlobal('navigator', { clipboard });
  const listen = vi.spyOn(window, 'addEventListener');
  function start() {
    const read = watchClipboardWrite.call(target);
    const onClick = listen.mock.calls.find(([type]) => type === 'click')?.[1] as EventListener;
    function click(path: EventTarget[] = [target]) {
      onClick({
        isTrusted: true,
        eventPhase: Event.CAPTURING_PHASE,
        composedPath: () => path,
      } as Event);
    }
    return { read, click };
  }
  return { clipboard, original, start };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([
  { attribute: 'type', hint: 'password' },
  { attribute: 'autocomplete', hint: 'one-time-code' },
  { attribute: 'name', hint: 'smsCode' },
])('suppresses a copy matching a protected $hint field', async ({ attribute, hint }) => {
  const { clipboard, original, start } = prepare();
  const shadow = document.body
    .appendChild(document.createElement('div'))
    .attachShadow({ mode: 'open' });
  const field = shadow.appendChild(document.createElement('input'));
  field.setAttribute(attribute, hint);
  field.value = 'fixture-value';
  const { click, read } = start();
  click();
  await clipboard.writeText(field.value);
  expect(await read(true)).toBeNull();
  expect(original).toHaveBeenCalledOnce();
  expect(clipboard.writeText).toBe(original);
});

test('checks values again at the write, even if the field is cleared before the write settles', async () => {
  const { clipboard, start } = prepare();
  const field = document.body.appendChild(document.createElement('input'));
  field.type = 'password';
  const { click, read } = start();
  click();
  field.value = 'new-fixture-value';
  const write = clipboard.writeText(field.value);
  field.value = '';
  await write;
  expect(await read(true)).toBeNull();
});

test.each([
  { hit: true, writes: ['ordinary'], expected: 'ordinary' },
  { hit: true, writes: ['one', 'two'], expected: null },
  { hit: false, writes: ['ordinary'], expected: null },
])(
  'returns only a single write for the intended click ($hit, $writes)',
  async ({ hit, writes, expected }) => {
    const { clipboard, start } = prepare();
    const { click, read } = start();
    click(hit ? undefined : [document.body]);
    await Promise.all(writes.map((value) => clipboard.writeText(value)));
    expect(await read(true)).toBe(expected);
  },
);
