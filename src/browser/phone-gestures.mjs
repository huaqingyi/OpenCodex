// 浏览器只限制手机页面的双指缩放。触屏横放时沿用屏幕短边，键盘弹出不改变判断。
export function phoneGestures(win = window, doc = document) {
  const touch = win.matchMedia('(pointer: coarse)');
  const narrow = win.matchMedia('(max-width: 767px)');
  const options = { capture: true, passive: false };
  const html = doc.documentElement;
  let active = false;
  function prevent(event) {
    // Safari 的系统手势还会发送 gesturestart。单指滚动、长按和文字选择不拦截。
    if (event.cancelable && (event.type !== 'touchstart' || event.touches?.length > 1))
      event.preventDefault();
  }
  function set(enabled) {
    if (enabled === active) return;
    active = enabled;
    const listen = enabled ? 'addEventListener' : 'removeEventListener';
    for (const name of ['touchstart', 'gesturestart', 'gesturechange'])
      doc[listen](name, prevent, options);
    html.toggleAttribute('data-oc-phone-gestures', enabled);
  }
  const sync = () => set((touch.matches || win.navigator.maxTouchPoints > 0) &&
    (narrow.matches || Math.min(win.screen.width, win.screen.height) < 768));
  sync();
  for (const query of [touch, narrow]) query.addEventListener('change', sync);
  win.addEventListener('pageshow', sync);
  return () => {
    for (const query of [touch, narrow]) query.removeEventListener('change', sync);
    win.removeEventListener('pageshow', sync);
    set(false);
  };
}
