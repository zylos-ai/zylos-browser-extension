// Runs in the element's own execution context, including iframe and shadow roots.
// `policy.otp` is computed by the extension from owner-only site rules (#54).
// `policy.password` likewise comes only from owner-only exact-origin rules (#68).
// Pages and Agents cannot set either; each applies only to its own field kind.
function domAction(action, option, policy) {
  const writeError = ({ password, otp }) =>
    password && policy?.password !== true
      ? 'Password fields are handled by the user unless the owner allows Agent password entry for this site in the extension panel'
      : otp && policy?.otp !== true
        ? 'OTP fields are handled by the user unless the owner allows Agent one-time-code entry for this site in the extension panel'
        : '';
  const kind = classifySensitiveField(this);
  const sensitive = kind.password || kind.otp;
  if (action === 'sensitive') return sensitive;
  const doc = this.ownerDocument;
  const view = doc.defaultView;
  const active = () => {
    let root = this.getRootNode();
    return root.activeElement === this;
  };
  const hit = (x, y) => {
    let element = this;
    for (;;) {
      const root = element.getRootNode();
      const found = root.elementFromPoint?.(x, y);
      if (!found || !(found === element || element.contains(found))) return false;
      if (!root.host) return true;
      element = root.host;
    }
  };
  const disabled = () =>
    this.matches?.(':disabled') || this.getAttribute('aria-disabled') === 'true';
  const state = () => {
    const r = this.getBoundingClientRect(),
      style = view.getComputedStyle(this);
    const visible =
      !!this.isConnected &&
      r.width > 0 &&
      r.height > 0 &&
      style.visibility !== 'hidden' &&
      style.display !== 'none';
    const role = this.getAttribute('role');
    const check = this.getAttribute('aria-checked');
    return {
      attached: this.isConnected,
      tag: this.tagName.toLowerCase(),
      role,
      text: (this.innerText || this.textContent || '').slice(0, 4000),
      ariaLabel: this.getAttribute('aria-label')?.slice(0, 512),
      title: this.getAttribute('title')?.slice(0, 512),
      // Value-free label/type, used to recognize irreversible clicks (#79).
      label: this.labels?.[0]
        ? (this.labels[0].innerText || this.labels[0].textContent || '').slice(0, 512)
        : undefined,
      inputType: this.tagName === 'INPUT' ? String(this.type || '').toLowerCase() : undefined,
      // Document coordinates, used to anchor the confirmation card (#79).
      rect: { x: r.x + view.scrollX, y: r.y + view.scrollY, width: r.width, height: r.height },
      href:
        /^(A|AREA)$/.test(this.tagName) && typeof this.href === 'string' && this.href.length <= 4000
          ? this.href
          : undefined,
      value: sensitive
        ? '[redacted]'
        : 'value' in this
          ? String(this.value).slice(0, 4000)
          : undefined,
      checked:
        check !== null
          ? check === 'mixed'
            ? 'mixed'
            : check === 'true'
          : 'checked' in this
            ? this.checked
            : undefined,
      selected:
        this.getAttribute('aria-selected') ?? ('selected' in this ? this.selected : undefined),
      expanded: this.hasAttribute('aria-expanded')
        ? this.getAttribute('aria-expanded') === 'true'
        : undefined,
      clickable: visible && !disabled() && hit(r.x + r.width / 2, r.y + r.height / 2),
      disabled: !!disabled(),
      readOnly: !!this.readOnly,
      visible,
      focused: active(),
      sensitive: !!sensitive,
      editable:
        !writeError(kind) &&
        !disabled() &&
        !this.readOnly &&
        (this.isContentEditable || /^(INPUT|TEXTAREA)$/.test(this.tagName)),
      // Read native playback facts without clicking a play/pause toggle or
      // exposing the media source URL. Use the element's own iframe realm.
      media:
        this instanceof view.HTMLMediaElement
          ? {
              paused: this.paused,
              ended: this.ended,
              seeking: this.seeking,
              currentTime: this.currentTime,
              duration: Number.isFinite(this.duration) ? this.duration : null,
              readyState: this.readyState,
              networkState: this.networkState,
              muted: this.muted,
              volume: this.volume,
              playbackRate: this.playbackRate,
              error: this.error ? { code: this.error.code } : null,
            }
          : undefined,
      options:
        this.tagName === 'SELECT'
          ? Array.from(this.options, (o) => ({
              value: o.value,
              label: o.label,
              selected: o.selected,
              disabled:
                o.disabled || (o.parentElement.tagName === 'OPTGROUP' && o.parentElement.disabled),
            }))
          : undefined,
      scroll: {
        x: this.scrollLeft,
        y: this.scrollTop,
        width: this.scrollWidth,
        height: this.scrollHeight,
        clientWidth: this.clientWidth,
        clientHeight: this.clientHeight,
      },
    };
  };
  if (action === 'inspect') return state();
  if (!this.isConnected) throw new Error('Element is detached');
  if (action === 'scroll-state')
    return {
      x: this.scrollLeft,
      y: this.scrollTop,
      width: this.scrollWidth,
      height: this.scrollHeight,
      clientWidth: this.clientWidth,
      clientHeight: this.clientHeight,
    };
  if (action === 'validate') return null;
  if (action === 'hit') return hit(option.x, option.y);
  if (action === 'frame-geometry') {
    const r = this.getBoundingClientRect();
    const m = view.getComputedStyle(this).transform;
    if (m && m !== 'none') {
      const matrix = new view.DOMMatrix(m);
      if (!matrix.is2D || Math.abs(matrix.b) > 0.001 || Math.abs(matrix.c) > 0.001)
        throw new Error('Rotated or perspective iframe geometry is unsupported');
    }
    const sx = r.width / this.offsetWidth,
      sy = r.height / this.offsetHeight;
    let left = r.left,
      top = r.top,
      right = r.right,
      bottom = r.bottom;
    for (let p = this; p; p = p.parentElement || p.getRootNode().host) {
      const s = view.getComputedStyle(p),
        b = p.getBoundingClientRect();
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') right = left;
      if (p !== this && /hidden|clip|auto|scroll/.test(s.overflowX)) {
        left = Math.max(left, b.left);
        right = Math.min(right, b.right);
      }
      if (p !== this && /hidden|clip|auto|scroll/.test(s.overflowY)) {
        top = Math.max(top, b.top);
        bottom = Math.min(bottom, b.bottom);
      }
    }
    return {
      x: r.x + this.clientLeft * sx,
      y: r.y + this.clientTop * sy,
      sx,
      sy,
      clip: {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
      },
    };
  }
  if (action === 'point') {
    if (option === true || option?.scroll)
      this.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const r = this.getBoundingClientRect();
    const x =
      (Math.max(0, r.left ?? r.x) + Math.min(view.innerWidth, r.right ?? r.x + r.width)) / 2;
    const y =
      (Math.max(0, r.top ?? r.y) + Math.min(view.innerHeight, r.bottom ?? r.y + r.height)) / 2;
    if (!r.width || !r.height || !hit(x, y)) throw new Error('Element not visible or covered');
    return { x, y };
  }
  if (action === 'focus') {
    // Key presses into credentials stay user-only, even where OTP fill is allowed.
    if (sensitive)
      throw new Error(
        kind.password
          ? 'Password fields are handled by the user'
          : 'OTP fields do not accept Agent key presses; use fill where the owner allowed it',
      );
    this.focus({ preventScroll: true });
    if (!active()) throw new Error('Could not focus element');
    return null;
  }
  if (['prepare-input', 'commit-input', 'read-input-state', 'write-sensitive'].includes(action)) {
    const assertEditable = () => {
      if (!this.isConnected) throw new Error('Element is detached');
      const blocked = writeError(classifySensitiveField(this));
      if (blocked) throw new Error(blocked);
      if (
        !(
          this instanceof view.HTMLInputElement ||
          this instanceof view.HTMLTextAreaElement ||
          this.isContentEditable
        ) ||
        disabled() ||
        this.readOnly ||
        this.matches?.('input[type=file]')
      )
        throw new Error('Element is not editable');
    };
    assertEditable();
    const inputState = () => {
      if (!this.isContentEditable)
        return {
          value: this.value,
          start: this.selectionStart,
          end: this.selectionEnd,
          direction: this.selectionDirection,
        };
      const selection = view.getSelection();
      const path = (node) => {
        const result = [];
        while (node && node !== this) {
          if (!node.parentNode) return null;
          result.unshift(Array.prototype.indexOf.call(node.parentNode.childNodes, node));
          node = node.parentNode;
        }
        return node === this ? result : null;
      };
      return {
        value: this.textContent,
        anchor: path(selection?.anchorNode),
        anchorOffset: selection?.anchorOffset,
        focus: path(selection?.focusNode),
        focusOffset: selection?.focusOffset,
      };
    };
    if (action === 'read-input-state') return inputState();
    if (action === 'write-sensitive') {
      // Owner-allowed password/OTP (#54, #68): write into this exact field, never
      // through page focus, which another frame could take before native input lands.
      const field = classifySensitiveField(this);
      if (!(field.password || field.otp) || this.isContentEditable)
        throw new Error('Element is not an allowed sensitive field');
      const text = String(option?.text ?? '');
      const proto =
        this instanceof view.HTMLTextAreaElement
          ? view.HTMLTextAreaElement.prototype
          : view.HTMLInputElement.prototype;
      const setValue = Object.getOwnPropertyDescriptor(proto, 'value').set;
      if (option?.replace) setValue.call(this, text);
      else {
        const start = this.selectionStart ?? this.value.length;
        const end = this.selectionEnd ?? start;
        setValue.call(this, this.value.slice(0, start) + text + this.value.slice(end));
      }
      this.dispatchEvent(
        new view.InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }),
      );
      this.dispatchEvent(new view.Event('change', { bubbles: true }));
      return { written: true };
    }
    if (action === 'prepare-input') {
      this.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      this.focus({ preventScroll: true });
      assertEditable();
      if (!active()) throw new Error('Could not focus element');
    } else if (!active()) throw new Error('Focus changed during input preview');
    if (
      action === 'commit-input' &&
      option &&
      typeof option === 'object' &&
      (option.replace
        ? inputState().value !== option.expected?.value
        : JSON.stringify(inputState()) !== JSON.stringify(option.expected))
    )
      throw new Error('Input value or selection changed during recovery');
    // Selection belongs immediately before the single native insertion, after preview.
    if (action === 'commit-input' && (typeof option === 'object' ? option?.replace : option)) {
      if (this.isContentEditable) {
        const range = doc.createRange();
        range.selectNodeContents(this);
        const selection = view.getSelection();
        if (!selection) throw new Error('Input selection is unavailable');
        selection.removeAllRanges();
        selection.addRange(range);
      } else this.select();
    }
    assertEditable();
    if (!active()) throw new Error('Focus changed during input preparation');
    // Lets the extension redact and audit an owner-allowed one-time code or password.
    if (action === 'commit-input') {
      const committed = classifySensitiveField(this);
      return committed.otp ? { otp: true } : committed.password ? { password: true } : null;
    }
    const r = this.getBoundingClientRect();
    return {
      x: r.x + Math.min(r.width / 2, 18),
      y: r.y + r.height / 2,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    };
  }
  if (action === 'check-focus') {
    if (sensitive) throw new Error('Password and OTP fields are handled by the user');
    if (!active()) throw new Error('Focus changed during input preview');
    return null;
  }
  if (action === 'select') {
    if (!(this instanceof view.HTMLSelectElement) || disabled())
      throw new Error('Element is not an enabled native select');
    if (!this.multiple && option.length !== 1) throw new Error('Single select requires one value');
    for (const value of option) {
      const o = Array.from(this.options).find((o) => o.value === value);
      if (!o || o.disabled || (o.parentElement.tagName === 'OPTGROUP' && o.parentElement.disabled))
        throw new Error('Option is unavailable');
    }
    for (const o of this.options) o.selected = option.includes(o.value);
    this.dispatchEvent(new view.Event('input', { bubbles: true }));
    this.dispatchEvent(new view.Event('change', { bubbles: true }));
    return state();
  }
  if (action === 'scroll') {
    const horizontal = option.deltaX !== 0;
    if (horizontal ? this.scrollWidth <= this.clientWidth : this.scrollHeight <= this.clientHeight)
      throw new Error('Element is not scrollable in this direction');
    this.scrollBy({ left: option.deltaX, top: option.deltaY, behavior: 'instant' });
    return { x: this.scrollLeft, y: this.scrollTop };
  }
  throw new Error('Unsupported DOM action');
}
