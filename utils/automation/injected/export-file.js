// Used only on the observed element. Link mode runs in a fresh isolated world.
// Button mode observes a page-generated Blob (even if immediately revoked).
// Never read a disk path, a previous download or an agent-supplied URL.
async function prepareExport(mode, limit, origin, href) {
  if (!this.isConnected || window !== top || location.origin !== origin) return null;
  let file, url, name, restore, closed;
  const target = this;
  const download = mode === 'link' ? target.getAttribute('download') : null;
  const unchanged = () =>
    target.isConnected && target.href === href && target.getAttribute('download') === download;
  const discard = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    if (mode === 'link' && url) URL.revokeObjectURL(url);
    restore?.();
    file = null;
  };
  if (mode === 'link') {
    if (!(target instanceof HTMLAnchorElement) || !target.hasAttribute('href')) return null;
    const source = new URL(target.href);
    if (
      source.href !== href ||
      source.origin !== origin ||
      !['https:', 'http:'].includes(source.protocol) ||
      source.username ||
      source.password
    )
      return null;
    const safeName = /^(?!\.+$)[^/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]{1,120}$/;
    const basename = decodeURIComponent(source.pathname.split('/').pop());
    name = download || basename;
    // Extensionless report endpoints must be explicitly marked as downloads.
    // Do not probe ordinary navigation links or guess a filename from the query.
    const needsName = download === '' && !basename.includes('.');
    // Without a download attribute, only a link whose path ends in a filename
    // with an extension counts as a file. Plain navigation links are never fetched.
    if (download === null && !/\.[^.]+$/.test(basename)) return null;
    if (!needsName && !safeName.test(name)) return null;
    // A single same-origin request. Both the browser and the Agent receive this
    // exact Blob. Never follow redirects or replay a site's original export.
    const response = await fetch(source.href, {
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    // Report only the name and size of an oversized file. Nothing is saved.
    const tooLarge = (bytes) => JSON.stringify({ tooLarge: bytes, name: needsName ? null : name });
    const declared = Number(response.headers.get('content-length'));
    if (!response.body || response.status !== 200 || response.redirected || declared > limit) {
      await response.body?.cancel();
      return response.status === 200 && !response.redirected && declared > limit
        ? tooLarge(declared)
        : null;
    }
    if (needsName) {
      // Only one attachment filename is accepted. Reject competing names,
      // invalid escapes and paths before saving.
      const header = response.headers.get('content-disposition') || '';
      const match =
        /^attachment\s*;\s*filename(?:\s*=\s*(?:"([^"\\]+)"|([\w.-]+))|\*\s*=\s*UTF-8''([\w.%~-]+))$/i.exec(
          header,
        );
      try {
        name = match?.[3] ? decodeURIComponent(match[3]) : match?.[1] || match?.[2];
      } catch {
        name = null;
      }
      if (!name || !safeName.test(name)) {
        await response.body.cancel();
        return null;
      }
    }
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return JSON.stringify({ tooLarge: size, name });
      }
      parts.push(value);
    }
    if (!size || !unchanged()) return null;
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    // Any type is accepted; the extension derives the shared MIME type.
    file = new Blob(parts, { type: type || '' });
    url = URL.createObjectURL(file);
  } else {
    // Bind to one trusted click on this element. If multiple Blobs are created,
    // attribution is uncertain. Keep the original download behavior untouched.
    let clickEvent,
      count = 0;
    const onClick = (e) => {
      if (!e.isTrusted) return;
      if (clickEvent || !e.composedPath().includes(target)) return discard();
      clickEvent = e;
      setTimeout(restore, 0);
    };
    const descriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    if (typeof descriptor?.value !== 'function' || !descriptor.configurable) return null;
    function capture(blob) {
      const generated = Reflect.apply(descriptor.value, this, arguments);
      // Ignore unrelated work after this click handler, including downloads
      // initiated by background timers. Keep a true Blob even after revocation.
      if (!closed && clickEvent?.eventPhase && blob instanceof Blob) {
        if (++count === 1 && blob.size > 0 && blob.size <= limit) {
          url = generated;
          file = Blob.prototype.slice.call(blob, 0, limit + 1);
        } else file = null;
      }
      return generated;
    }
    restore = () => {
      window.removeEventListener('click', onClick, true);
      if (Object.getOwnPropertyDescriptor(URL, 'createObjectURL')?.value === capture)
        Object.defineProperty(URL, 'createObjectURL', descriptor);
    };
    Object.defineProperty(URL, 'createObjectURL', { ...descriptor, value: capture });
    window.addEventListener('click', onClick, true);
  }
  const timeout = setTimeout(discard, 30000);
  return async function (op) {
    if (closed) return null;
    if (op === 'save' && mode === 'link') {
      if (!unchanged()) return null;
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      return true;
    }
    if (op === 'source') return file ? url : null;
    try {
      if (op !== 'read' || !file || file.size > limit) return null;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > limit || closed) return null;
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192)
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(binary);
    } finally {
      discard();
    }
  };
}
