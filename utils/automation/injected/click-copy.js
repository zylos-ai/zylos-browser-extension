// Runs in the target element's page world. Observe the page's own write
// without opening the shared system clipboard or altering the copied text.
function watchClipboardWrite() {
  const target = this;
  const frame = target.ownerDocument.defaultView;
  const clipboard = frame.navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') return null;

  const previous = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
  const original = clipboard.writeText;
  let click;
  let attempts = 0;
  let result;
  let timeout;
  let closed = false;

  function onClick(event) {
    if (!event.isTrusted) return;
    frame.removeEventListener('click', onClick, true);
    if (event.composedPath().includes(target)) click = event;
  }

  function writeText(...args) {
    const capturesClick = !closed && this === clipboard && click && click.eventPhase !== Event.NONE;
    const write = Reflect.apply(original, this, args);
    if (capturesClick) {
      attempts++;
      result = Promise.resolve(write).then(
        () => (typeof args[0] === 'string' && args[0].length <= 8192 ? args[0] : null),
        () => null,
      );
    }
    return write;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    frame.removeEventListener('click', onClick, true);
    // Preserve any update the page made while the click was handling.
    if (Object.getOwnPropertyDescriptor(clipboard, 'writeText')?.value === writeText) {
      if (previous) Object.defineProperty(clipboard, 'writeText', previous);
      else delete clipboard.writeText;
    }
  }

  try {
    Object.defineProperty(clipboard, 'writeText', {
      configurable: true,
      writable: true,
      value: writeText,
    });
  } catch {
    return null;
  }
  frame.addEventListener('click', onClick, true);
  timeout = setTimeout(close, 3000);

  return async function (read) {
    close();
    if (!read || attempts !== 1) return null;
    let readTimeout;
    try {
      return await Promise.race([
        result,
        new Promise((resolve) => {
          readTimeout = setTimeout(() => resolve(null), 750);
        }),
      ]);
    } finally {
      clearTimeout(readTimeout);
    }
  };
}
