const keys = new Set(['Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'Home', 'End',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown']);
const clamp = value => Math.max(0, Math.min(1, value));
const delta = value => Math.max(-2000, Math.min(2000, value));

// 使用画面中的相对坐标。页面缩放、横竖屏切换时不沿用旧的像素比例。
export function point(rect, event) {
  return {
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height)
  };
}

export function bindInput(canvas, keyboard, send) {
  const abort = new AbortController();
  const listen = (target, name, fn) =>
    target.addEventListener(name, fn, { signal: abort.signal, passive: false });
  let drag, wheel, timer, hover, composing = false, previous;
  function flush() {
    timer = undefined;
    if (wheel) send(wheel);
    else if (hover) send(hover);
    wheel = hover = undefined;
  }
  function scroll(p, dx, dy) {
    const rect = canvas.getBoundingClientRect();
    wheel = { op: 'wheel', ...p,
      dx: delta((wheel?.dx || 0) + dx * canvas.width / rect.width),
      dy: delta((wheel?.dy || 0) + dy * canvas.height / rect.height) };
    timer ??= setTimeout(flush, 24);
  }
  listen(canvas, 'wheel', e => {
    e.preventDefault();
    e.stopPropagation();
    const factor = [1, 16, canvas.clientHeight][e.deltaMode] || 1;
    scroll(point(canvas.getBoundingClientRect(), e), e.deltaX * factor, e.deltaY * factor);
  });
  listen(canvas, 'pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    canvas.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, scrolling: false };
  });
  listen(canvas, 'pointermove', e => {
    if (!e.isPrimary) return;
    const p = point(canvas.getBoundingClientRect(), e);
    if (!drag) {
      if (e.pointerType === 'mouse') {
        hover = { op: 'move', ...p };
        timer ??= setTimeout(flush, 45);
      }
      return;
    }
    if (drag.id !== e.pointerId) return;
    const dx = drag.x - e.clientX, dy = drag.y - e.clientY;
    if (!drag.scrolling && Math.hypot(dx, dy) < 6) return;
    drag.scrolling = true;
    drag.x = e.clientX;
    drag.y = e.clientY;
    scroll(p, dx, dy);
  });
  listen(canvas, 'pointercancel', () => { drag = undefined; });
  listen(canvas, 'pointerup', e => {
    if (drag?.id !== e.pointerId) return;
    const clicked = !drag.scrolling;
    drag = undefined;
    if (!clicked) return;
    e.preventDefault();
    e.stopPropagation();
    const double = !!previous && e.timeStamp - previous.time < 350 &&
      Math.hypot(e.clientX - previous.x, e.clientY - previous.y) < 5;
    previous = { time: e.timeStamp, x: e.clientX, y: e.clientY };
    clearTimeout(timer);
    flush();
    // iOS 要求在手势内同步聚焦。远端返回非编辑区域时马上收起键盘。
    if (e.pointerType === 'touch') keyboard.focus({ preventScroll: true });
    else canvas.focus({ preventScroll: true });
    send({ op: 'click', ...point(canvas.getBoundingClientRect(), e), double });
  });
  listen(canvas, 'click', e => e.stopPropagation());
  function text(value) {
    if (!value) return;
    // 长粘贴按 Unicode 字符切分，不拆开代理对。
    const chars = Array.from(value);
    for (let i = 0; i < Math.min(chars.length, 16384); i += 1600)
      send({ op: 'text', text: chars.slice(i, i + 1600).join('') });
  }
  for (const target of [canvas, keyboard]) {
    listen(target, 'keydown', e => {
      e.stopPropagation();
      if (e.isComposing || composing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return;
      if (keys.has(e.key)) {
        e.preventDefault();
        send({ op: 'key', key: e.key, shift: e.shiftKey });
      } else if (target === canvas && Array.from(e.key).length === 1) {
        e.preventDefault();
        text(e.key);
      }
    });
    listen(target, 'keyup', e => e.stopPropagation());
    listen(target, 'paste', e => {
      e.preventDefault();
      e.stopPropagation();
      text(e.clipboardData?.getData('text/plain'));
    });
  }
  // 等待输入法选词完成，避免重复发送中间的拼音和最终文字。
  listen(keyboard, 'compositionstart', () => { composing = true; });
  function commit() {
    if (composing) return;
    text(keyboard.value);
    keyboard.value = '';
  }
  listen(keyboard, 'compositionend', () => {
    composing = false;
    queueMicrotask(commit);
  });
  listen(keyboard, 'beforeinput', e => {
    if (e.isComposing || composing) return;
    const key = { deleteContentBackward: 'Backspace', deleteContentForward: 'Delete',
      insertParagraph: 'Enter', insertLineBreak: 'Enter' }[e.inputType];
    if (key) {
      e.preventDefault();
      send({ op: 'key', key });
    }
  });
  listen(keyboard, 'input', e => { if (!e.isComposing) commit(); });
  return {
    focus(editable) {
      if (editable && document.activeElement === canvas) keyboard.focus({ preventScroll: true });
      if (!editable && document.activeElement === keyboard) canvas.focus({ preventScroll: true });
    },
    dispose() {
      clearTimeout(timer);
      keyboard.value = '';
      abort.abort();
    }
  };
}
