// 只有预览自己创建且尚未交给桌面的视图可以在空闲时释放。切换标签保留短暂回切时间。
export function previewSurfaces() {
  const owned = new Map();
  const pins = new Map();
  function adopted(item) {
    const { manager, host, c, t } = item;
    return host.isDisposed || host.state?.isVisible || host.isBrowserUseActive ||
      host.isAwaitingWindowTransfer?.() || manager.pages.getHost(c, t) !== host ||
      manager.pages.hasPresentedMount?.(c, t) || manager.isTabDetached?.(c,t);
  }
  function remove(item) {
    clearTimeout(item.cleanup);
    if (!owned.delete(item.host) || adopted(item) || item.host.isTabCaptureActive) return;
    // 保留标签状态和导航记录。释放时再核对同一个原生视图，避免关闭刚替换的页面。
    item.manager.pages.disposeCurrentHost?.(item.host);
  }
  function idle(item) {
    if (!item || item.pin) return;
    clearTimeout(item.cleanup);
    item.cleanup = setTimeout(() => remove(item), 30000);
    item.cleanup.unref?.();
  }
  function track(manager, host, c, t) {
    const item = { manager, host, c, t };
    owned.set(host, item);
    idle(item);
    // 快速浏览大量标签时限制空闲渲染器数量。
    if (owned.size > 6) {
      const old = [...owned.values()].find(other => other !== item && !other.pin);
      if (old) remove(old);
    }
  }
  function release(id) {
    const pin = pins.get(id);
    if (!pin) return;
    pins.delete(id);
    clearTimeout(pin.timer);
    const { manager, host, key } = pin;
    // 缩略图正由宿主采集时，由宿主自己恢复其绘制状态。
    if (pin.paint && !host.isDisposed && !manager.tabCaptureActiveKeys?.has(key) &&
        ![...pins.values()].some(other => other.host === host && other.paint))
      host.setTabCaptureActive?.(false);
    const item = owned.get(host);
    if (item?.pin === id) {
      item.pin = undefined;
      idle(item);
    }
  }
  function bind(id, client, manager, host, key) {
    let pin = pins.get(id);
    if (pin && (pin.host !== host || pin.client !== client || pin.key !== key)) return false;
    if (!pin) {
      pin = { client, manager, host, key, paint: false };
      pins.set(id, pin);
    }
    const item = owned.get(host);
    if (item) {
      clearTimeout(item.cleanup);
      item.pin = id;
    }
    clearTimeout(pin.timer);
    // 网关崩溃或网络断开时也能自动撤销预览，不需要等到下次有人打开。
    pin.timer = setTimeout(() => release(id), 15000);
    pin.timer.unref?.();
    if (!host.state?.isVisible && !host.isBrowserUseActive && !host.isTabCaptureActive &&
        typeof host.setTabCaptureActive === 'function') {
      // 隐藏的 Electron 页面会被冻结。复用宿主的不可交互取景层，避免切换用户焦点。
      host.setTabCaptureActive(true);
      pin.paint = true;
    }
    return true;
  }
  return {
    track, bind, release,
    blocks(client, key) {
      // 网页工具栏也走宿主命令。任务操作期间禁止通过地址栏或导航按钮改变同一页面。
      for (const pin of pins.values())
        if (pin.client === client && pin.key === key && pin.host.isBrowserUseActive) return true;
      return false;
    },
    releaseClient(client) {
      for (const [id, pin] of pins) if (pin.client === client) release(id);
    },
    dispose() {
      for (const id of pins.keys()) release(id);
      for (const item of owned.values()) remove(item);
    }
  };
}
