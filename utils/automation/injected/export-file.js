// Used only on the observed element. Link mode runs in a fresh isolated world.
// Button mode observes a page-generated Blob (even if immediately revoked).
// Never read a disk path, a previous download or an agent-supplied URL.
async function prepareExport(mode, limit, origin, href, retarget, budgetMs) {
  if (!this.isConnected || window !== top || location.origin !== origin) return null;
  let file, url, name, restore, closed, status, adopt;
  // Set when a new-tab submission or link of this click was kept in this tab.
  // `retarget` names a one-command CDP binding and a token: the extension must
  // learn this before the navigation's response, when CDP cannot reach the
  // page. Take the binding off the global object at once.
  let retargeted = false;
  let signal = null;
  if (retarget && typeof retarget.name === 'string' && typeof retarget.token === 'string') {
    signal = typeof window[retarget.name] === 'function' ? window[retarget.name] : null;
    delete window[retarget.name];
  }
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
    // A redirect is reported (opaque, target unread) so button mode can be used:
    // it captures the browser's own redirect chain with the final URL checked.
    // Small files keep a fixed 15 s window. With a chunk-capable relay a
    // large file streams while bytes arrive: 120 s for the response to start,
    // then abort after 60 s without bytes. `budgetMs` (the command's remaining
    // time) bounds the whole transfer, so the page never keeps downloading
    // after the command has ended. Every exit clears both timers.
    const large = limit > 8 << 20;
    const controller = new AbortController();
    const total = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : large ? 900000 : 15000;
    let idle;
    const touch = (ms) => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), ms);
    };
    const whole = setTimeout(() => controller.abort(), large ? total : Math.min(15000, total));
    if (large) touch(120000);
    try {
      const response = await fetch(source.href, {
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'manual',
        signal: controller.signal,
      });
      if (large) touch(60000);
      // Report only the name and size of an oversized file. Nothing is saved.
      if (response.type === 'opaqueredirect') return JSON.stringify({ redirected: true });
      const tooLarge = (bytes) =>
        JSON.stringify({ tooLarge: bytes, name: needsName ? null : name });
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
        if (large) touch(60000);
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
    } finally {
      clearTimeout(idle);
      clearTimeout(whole);
    }
  } else {
    // Bind to one trusted click on this element. From that click until the
    // first page-triggered download (or the window ends), observe Blobs the page
    // creates and anchor downloads of blob:/data: URLs, including those started
    // after an await or a timer. The download is suppressed: the file goes to
    // the Agent only, never to the owner's disk. Exactly one download may occur.
    let clickEvent,
      triggers = 0,
      created = [];
    const onClick = (e) => {
      if (!e.isTrusted) {
        // A connected anchor clicked by script: suppress our candidate here too.
        if (clickEvent && intercept(e.target, e)) e.preventDefault();
        return;
      }
      if (clickEvent || !e.composedPath().includes(target)) return discard();
      clickEvent = e;
      clickedAt = Date.now();
      const anchor = e.composedPath().find((node) => node instanceof HTMLAnchorElement);
      if (anchor && !anchor.hasAttribute('download')) keepInTab(anchor, null, anchor.href);
    };
    // A new-tab result (form target=_blank, formtarget, <a target=_blank>)
    // cannot be captured: CDP cannot pause a new tab's first request. When the
    // extension intercepts this tab's navigations, keep that one submission or
    // link in this tab for one navigation and restore the attribute at once.
    // The extension aborts it unless the response is a file, so the page is
    // never navigated away. Only same-origin http(s) destinations, only within
    // RETARGET_MS of the agent's click, only once. Named targets that are
    // frames on this page, and window.open(), are left alone.
    const RETARGET_MS = 10000;
    let clickedAt = 0;
    const formSubmit = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'submit');
    const opensWindow = (value) => {
      const name = (value || '').trim();
      if (!name || ['_self', '_parent', '_top'].includes(name.toLowerCase())) return false;
      if (name.toLowerCase() === '_blank') return true;
      // A named target that is a frame on this page is not a new tab.
      for (const frame of document.querySelectorAll('iframe, frame'))
        if (frame.name === name) return false;
      return true;
    };
    function keepInTab(owner, submitter, destination) {
      if (!signal || retargeted || closed || !clickedAt || Date.now() - clickedAt > RETARGET_MS)
        return;
      let dest;
      try {
        dest = new URL(destination, document.baseURI);
      } catch {
        return;
      }
      if (
        dest.origin !== origin ||
        !['https:', 'http:'].includes(dest.protocol) ||
        dest.username ||
        dest.password
      )
        return;
      // The element whose attribute decides the target: formtarget, then
      // target, then <base target>. Override on the deciding element only.
      const holder = submitter?.hasAttribute('formtarget') ? submitter : owner;
      const attr = holder === submitter ? 'formtarget' : 'target';
      const had = holder.hasAttribute(attr);
      const before = holder.getAttribute(attr);
      const effective = had
        ? before
        : document.querySelector('base[target]')?.getAttribute('target') || '';
      if (!opensWindow(effective)) return;
      retargeted = true;
      try {
        signal(retarget.token);
      } catch {
        return;
      }
      holder.setAttribute(attr, '_self');
      // The target is chosen synchronously after the event; restore right after.
      setTimeout(() => {
        if (holder.getAttribute(attr) !== '_self') return;
        if (had) holder.setAttribute(attr, before);
        else holder.removeAttribute(attr);
      }, 0);
    }
    const submitterOf = (event) =>
      event.submitter instanceof HTMLElement && event.submitter.form === event.target
        ? event.submitter
        : null;
    const onSubmit = (e) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement) || !clickEvent) return;
      const submitter = submitterOf(e);
      keepInTab(
        form,
        submitter,
        submitter?.hasAttribute('formaction') ? submitter.formAction : form.action,
      );
    };
    // form.submit() fires no submit event.
    function submit() {
      if (this instanceof HTMLFormElement && clickEvent) keepInTab(this, null, this.action);
      return Reflect.apply(formSubmit.value, this, arguments);
    }
    const descriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const clickDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'click');
    const dispatchDescriptor = Object.getOwnPropertyDescriptor(
      EventTarget.prototype,
      'dispatchEvent',
    );
    if (
      typeof descriptor?.value !== 'function' ||
      !descriptor.configurable ||
      typeof clickDescriptor?.value !== 'function' ||
      !clickDescriptor.configurable ||
      typeof dispatchDescriptor?.value !== 'function' ||
      !dispatchDescriptor.configurable ||
      typeof formSubmit?.value !== 'function' ||
      !formSubmit.configurable
    )
      return null;
    const decodeData = (href) => {
      const comma = href.indexOf(',');
      if (comma < 0) return null;
      const meta = href.slice(5, comma);
      const payload = href.slice(comma + 1);
      const base64 = /;base64$/i.test(meta);
      const type = meta.split(';')[0].trim().toLowerCase();
      if ((base64 ? Math.floor((payload.length * 3) / 4) - 2 : payload.length / 3) > limit)
        return { tooLarge: base64 ? Math.floor((payload.length * 3) / 4) : payload.length };
      try {
        if (base64) {
          const binary = atob(decodeURIComponent(payload));
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          return { blob: new Blob([bytes], { type }) };
        }
        return { blob: new Blob([decodeURIComponent(payload)], { type }) };
      } catch {
        return null;
      }
    };
    // Returns true when this anchor click is the observed download (suppress it).
    function intercept(anchor, event) {
      if (closed || !clickEvent || !(anchor instanceof HTMLAnchorElement)) return false;
      if (event && event.type !== 'click') return false;
      if (!anchor.hasAttribute('download')) return false;
      const link = anchor.href;
      let blob;
      if (link.startsWith('blob:')) {
        blob = created.find((entry) => entry.url === link)?.blob;
        // A Blob made before the agent's click is not attributable to it.
        if (!blob) return false;
      } else if (link.startsWith('data:')) {
        const decoded = decodeData(link);
        if (decoded?.tooLarge) blob = { size: decoded.tooLarge };
        else blob = decoded?.blob;
        if (!blob) {
          triggers++;
          file = null;
          return true;
        }
      } else return false;
      if (++triggers === 1) {
        name = anchor.getAttribute('download') || 'download';
        url = link.startsWith('blob:') ? link : '';
        file = blob;
      } else file = null;
      return true;
    }
    function capture(blob) {
      const generated = Reflect.apply(descriptor.value, this, arguments);
      // Keep a true Blob even after revocation. Only Blobs created after the
      // agent's click count; earlier ones are not attributable to it.
      if (!closed && clickEvent && blob instanceof Blob && created.length < 64)
        created.push({
          url: generated,
          blob: Blob.prototype.slice.call(blob, 0, limit + 1, blob.type),
        });
      return generated;
    }
    function click() {
      if (intercept(this)) return;
      // A script opening a new-tab link right after the click (same rules).
      if (clickEvent && this instanceof HTMLAnchorElement && !this.hasAttribute('download'))
        keepInTab(this, null, this.href);
      return Reflect.apply(clickDescriptor.value, this, arguments);
    }
    function dispatchEvent(event) {
      if (event instanceof Event && intercept(this, event)) {
        // Detached anchors never reach the window listener.
        return false;
      }
      return Reflect.apply(dispatchDescriptor.value, this, arguments);
    }
    restore = () => {
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('submit', onSubmit, true);
      if (Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'submit')?.value === submit)
        Object.defineProperty(HTMLFormElement.prototype, 'submit', formSubmit);
      if (Object.getOwnPropertyDescriptor(URL, 'createObjectURL')?.value === capture)
        Object.defineProperty(URL, 'createObjectURL', descriptor);
      if (Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'click')?.value === click)
        Object.defineProperty(HTMLElement.prototype, 'click', clickDescriptor);
      if (
        Object.getOwnPropertyDescriptor(EventTarget.prototype, 'dispatchEvent')?.value ===
        dispatchEvent
      )
        Object.defineProperty(EventTarget.prototype, 'dispatchEvent', dispatchDescriptor);
      created = [];
    };
    Object.defineProperty(URL, 'createObjectURL', { ...descriptor, value: capture });
    Object.defineProperty(HTMLElement.prototype, 'click', { ...clickDescriptor, value: click });
    Object.defineProperty(EventTarget.prototype, 'dispatchEvent', {
      ...dispatchDescriptor,
      value: dispatchEvent,
    });
    window.addEventListener('click', onClick, true);
    if (signal) {
      Object.defineProperty(HTMLFormElement.prototype, 'submit', { ...formSubmit, value: submit });
      window.addEventListener('submit', onSubmit, true);
    }
    status = () => {
      if (!triggers) return null;
      if (triggers > 1 || !file) return { state: 'invalid' };
      if (file.size > limit) return { state: 'tooLarge', bytes: file.size, name };
      if (!file.size) return { state: 'invalid' };
      return { state: 'ready', bytes: file.size, name };
    };
    // A download the hooks missed (e.g. location = blob:) is saved by the
    // browser; adopt it only if it is the single Blob created after the click.
    adopt = () => {
      if (triggers || created.length !== 1) return null;
      triggers = 1;
      url = created[0].url;
      file = created[0].blob;
      return url;
    };
  }
  let timeout = setTimeout(discard, mode === 'link' && limit <= 8 << 20 ? 30000 : 160000);
  return async function (op, offset) {
    if (closed) return null;
    if (op === 'status') return status ? status() : null;
    if (op === 'retargeted') return retargeted;
    // One bounded chunk of the observed file, Base64. The caller assembles.
    if (op === 'chunk') {
      // A large file is read in many chunks: while the extension keeps reading,
      // keep the file; discard it 60 s after the last read.
      clearTimeout(timeout);
      timeout = setTimeout(discard, 60000);
      // Link mode has no status; its file exists only after a complete fetch.
      if (
        !file ||
        (status && status()?.state !== 'ready') ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return null;
      const part = new Uint8Array(await file.slice(offset, offset + 786432).arrayBuffer());
      let binary = '';
      for (let i = 0; i < part.length; i += 8192)
        binary += String.fromCharCode(...part.subarray(i, i + 8192));
      return btoa(binary);
    }
    if (op === 'save' && mode === 'link') {
      if (!unchanged()) return null;
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      return true;
    }
    if (op === 'source') return adopt ? adopt() : file ? url : null;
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
