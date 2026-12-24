// 原生消息和输入由宿主及时处理。这里只有增强层的绘制请求，按插件合并。
// 连续输出中的结构变更最多每 100ms 扫描一次，显式交互和设置更新可提前绘制。
export function renderQueue(render, clock = globalThis) {
  let frame, timer, all = false, disposed = false, last = -Infinity;
  let dirty = new Set();
  function flush() {
    frame = undefined;
    if (disposed) return;
    const full = all;
    const selected = dirty;
    all = false;
    dirty = new Set();
    if (full) last = clock.performance.now();
    render(full ? null : selected);
  }
  function next() {
    if (frame === undefined) frame = clock.requestAnimationFrame(flush);
  }
  function schedule(id) {
    if (disposed) return;
    if (id === undefined) {
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
      all = true;
    } else if (!all) dirty.add(id);
    next();
  }
  function changed() {
    if (disposed || all || timer !== undefined) return;
    const delay = 100 - (clock.performance.now() - last);
    if (delay <= 0) schedule();
    else timer = clock.setTimeout(() => {
      timer = undefined;
      schedule();
    }, delay);
  }
  return {
    schedule, changed,
    dispose() {
      disposed = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      if (frame !== undefined) clock.cancelAnimationFrame(frame);
      dirty.clear();
    }
  };
}
