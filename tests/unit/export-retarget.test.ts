// Button mode keeps a new-tab submission or link of the agent's click in this
// tab for one navigation, so the tab's intercepted response can be captured.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import source from '../../utils/automation/injected/export-file.js?raw';

const prepareExport = new Function(`return (${source})`)() as (
  this: Element,
  mode: string,
  limit: number,
  origin: string,
  href: string,
  retarget: { name: string; token: string } | null,
) => Promise<(op: string) => Promise<unknown>>;
const origin = location.origin;

// jsdom does not navigate; record each submission's effective target instead.
let seen: { target: string | null; formtarget?: string | null }[] = [];
function track(form: HTMLFormElement, submitter?: HTMLElement) {
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    seen.push({
      target: form.getAttribute('target'),
      formtarget: submitter?.getAttribute('formtarget'),
    });
  });
}
// jsdom cannot make a trusted event. Call the script's window click listener
// with one, as the browser would for the agent's real click.
let onClick: ((e: object) => void) | undefined;
const click = (el: Element) => {
  const path: EventTarget[] = [];
  for (let n: Node | null = el; n; n = n.parentNode) path.push(n);
  onClick!({ isTrusted: true, target: el, composedPath: () => [...path, window] });
};
// Stand-in for the CDP binding the extension adds for one command.
let reports: string[] = [];
async function arm(el: Element, retarget = true) {
  (window as any).__coco_test = (token: string) => void reports.push(token);
  const add = vi.spyOn(window, 'addEventListener');
  const handle = await prepareExport.call(
    el,
    'button',
    1000,
    origin,
    '',
    retarget ? { name: '__coco_test', token: 't0k' } : null,
  );
  // The binding is taken off the global object at once.
  if (retarget) expect((window as any).__coco_test).toBeUndefined();
  onClick = add.mock.calls.find(([type]) => type === 'click')![1] as (e: object) => void;
  add.mockRestore();
  return handle;
}
beforeEach(() => {
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  seen = [];
  reports = [];
});
afterEach(() => vi.useRealTimers());

describe('new-tab exports kept in this tab', () => {
  it('submits a target=_blank form to _self once and restores the target', async () => {
    document.body.innerHTML =
      '<form method="post" action="/export" target="_blank"><button>Go</button></form>';
    const form = document.querySelector('form')!;
    const button = document.querySelector('button')!;
    track(form);
    const handle = await arm(button);
    click(button);
    form.requestSubmit(button);
    expect(seen).toEqual([{ target: '_self', formtarget: undefined }]);
    await new Promise((r) => setTimeout(r, 5));
    expect(form.getAttribute('target')).toBe('_blank');
    expect(await handle('retargeted')).toBe(true);
    // Reported before the navigation starts, once.
    expect(reports).toEqual(['t0k']);
    // Only once.
    form.requestSubmit(button);
    expect(seen[1]!.target).toBe('_blank');
    await handle('discard');
  });
  it('overrides formtarget on the submitter and restores it', async () => {
    document.body.innerHTML =
      '<form action="/export"><input type="image" formtarget="report" alt="x"></form>';
    const form = document.querySelector('form')!;
    const input = document.querySelector('input')!;
    track(form, input);
    const handle = await arm(input);
    click(input);
    form.requestSubmit(input);
    expect(seen).toEqual([{ target: null, formtarget: '_self' }]);
    await new Promise((r) => setTimeout(r, 5));
    expect(input.getAttribute('formtarget')).toBe('report');
    expect(form.hasAttribute('target')).toBe(false);
    await handle('discard');
  });
  it('covers <base target=_blank> and script form.submit()', async () => {
    document.head.innerHTML = '<base target="_blank">';
    document.body.innerHTML = '<button>Go</button><form action="/export"></form>';
    const form = document.querySelector('form')!;
    const button = document.querySelector('button')!;
    const native = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'submit')!;
    const targets: (string | null)[] = [];
    // Stand-in for the native submit (jsdom does not navigate).
    Object.defineProperty(HTMLFormElement.prototype, 'submit', {
      ...native,
      value: function (this: HTMLFormElement) {
        targets.push(this.getAttribute('target'));
      },
    });
    try {
      const handle = await arm(button);
      click(button);
      form.submit();
      expect(targets).toEqual(['_self']);
      await new Promise((r) => setTimeout(r, 5));
      expect(form.hasAttribute('target')).toBe(false);
      await handle('discard');
    } finally {
      Object.defineProperty(HTMLFormElement.prototype, 'submit', native);
    }
  });
  it('keeps a same-origin target=_blank link in this tab', async () => {
    document.body.innerHTML = '<a href="/file" target="_blank">File</a>';
    const link = document.querySelector('a')!;
    let during: string | null = null;
    link.addEventListener('click', (e) => {
      during = link.getAttribute('target');
      e.preventDefault();
    });
    const handle = await arm(link);
    click(link);
    link.click(); // the default action reads the target after the window listener
    expect(during).toBe('_self');
    await new Promise((r) => setTimeout(r, 5));
    expect(link.getAttribute('target')).toBe('_blank');
    await handle('discard');
  });
  it('leaves cross-origin, frame-named, _self and unarmed targets alone', async () => {
    document.body.innerHTML = `
      <iframe name="sink"></iframe>
      <form id="cross" action="https://other.test/x" target="_blank"><button id="b1">1</button></form>
      <form id="frame" action="/x" target="sink"><button id="b2">2</button></form>
      <form id="self" action="/x"><button id="b3">3</button></form>
      <form id="off" action="/x" target="_blank"><button id="b4">4</button></form>`;
    for (const [id, retarget] of [
      ['b1', true],
      ['b2', true],
      ['b3', true],
      ['b4', false],
    ] as const) {
      const button = document.getElementById(id) as HTMLButtonElement;
      const form = button.form!;
      const before = form.getAttribute('target');
      seen = [];
      track(form);
      const handle = await arm(button, retarget);
      click(button);
      form.requestSubmit(button);
      expect(seen[0]!.target, id).toBe(before);
      expect(await handle('retargeted'), id).toBe(false);
      expect(reports, id).toEqual([]);
      await handle('discard');
    }
  });
  it('restores HTMLFormElement.prototype.submit on discard', async () => {
    document.body.innerHTML = '<button>Go</button>';
    const native = HTMLFormElement.prototype.submit;
    const handle = await arm(document.querySelector('button')!);
    expect(HTMLFormElement.prototype.submit).not.toBe(native);
    await handle('discard');
    expect(HTMLFormElement.prototype.submit).toBe(native);
  });
});
