// Runs in the target element's page world. Observe the page's own write
// without opening the shared system clipboard or altering the copied text.
function watchClipboardWrite() {
  const target = this;
  const frame = target.ownerDocument.defaultView;
  const clipboard = frame.navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') return null;

  const previous = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
  const original = clipboard.writeText;
  const doc = target.ownerDocument;
  const sensitiveValues = new Set();
  let incomplete = false;
  let click;
  let attempts = 0;
  let result = null;
  let timeout;
  let closed = false;
  let discarded = false;

  function collectSensitiveValues() {
    if (incomplete) return;
    try {
      const roots = new Set([doc, target.getRootNode()]);
      let visited = 0;
      for (const root of roots) {
        const walker = doc.createTreeWalker(root, frame.NodeFilter.SHOW_ELEMENT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (++visited > 30_000) {
            incomplete = true;
            return;
          }
          if (node.shadowRoot) roots.add(node.shadowRoot);
          if (node.tagName !== 'INPUT') continue;
          const { password, otp } = classifySensitiveField(node);
          if (!password && !otp) continue;
          const value = node.value.trim();
          if (value.length > 8192) {
            incomplete = true;
            return;
          }
          if (value) sensitiveValues.add(value);
          if (sensitiveValues.size > 256) {
            incomplete = true;
            return;
          }
        }
      }
    } catch {
      incomplete = true;
    }
  }

  function suppress(text) {
    if (discarded || incomplete) return true;
    const normalized = text.trim();
    for (const value of sensitiveValues) {
      if (
        value === normalized ||
        (value.length >= 6 && normalized.includes(value)) ||
        (normalized.length >= 6 && value.includes(normalized))
      )
        return true;
    }
    return false;
  }

  collectSensitiveValues();

  function onClick(event) {
    if (!event.isTrusted) return;
    frame.removeEventListener('click', onClick, true);
    if (event.composedPath().includes(target)) click = event;
  }

  function writeText(...args) {
    const capturesClick = !closed && this === clipboard && click && click.eventPhase !== Event.NONE;
    if (!capturesClick || ++attempts !== 1) return Reflect.apply(original, this, args);

    let captured = null;
    if (typeof args[0] === 'string' && args[0].length <= 8192) {
      collectSensitiveValues();
      if (!suppress(args[0])) captured = args[0];
    }
    const write = Reflect.apply(original, this, args);
    result = Promise.resolve(write).then(
      () => captured,
      () => null,
    );
    return write;
  }

  function stopWatching() {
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

  function discard() {
    discarded = true;
    sensitiveValues.clear();
    result = null;
    stopWatching();
  }

  try {
    Object.defineProperty(clipboard, 'writeText', {
      configurable: true,
      writable: true,
      value: writeText,
    });
  } catch {
    sensitiveValues.clear();
    return null;
  }
  frame.addEventListener('click', onClick, true);
  timeout = setTimeout(discard, 3000);

  return async function (read) {
    let readTimeout;
    try {
      if (!read || closed || attempts !== 1) return null;
      stopWatching();
      collectSensitiveValues();
      const text = await Promise.race([
        result,
        new Promise((resolve) => {
          readTimeout = setTimeout(() => resolve(null), 750);
        }),
      ]);
      if (typeof text !== 'string') return null;
      collectSensitiveValues();
      return suppress(text) ? null : text;
    } finally {
      clearTimeout(readTimeout);
      discard();
    }
  };
}
