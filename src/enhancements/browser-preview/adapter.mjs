import { moduleCache } from '../../bridge/desktop-adapter.mjs';

// 浏览器按需加载。只检查已执行模块的导出，避免初始化会话或再次运行模块工厂。
export function browserManager(value) {
  if (!value || typeof value !== 'object') return false;
  const pages = Object.getOwnPropertyDescriptor(value, 'pages')?.value;
  return typeof pages?.getHost === 'function' && typeof pages.getWebview === 'function' &&
    typeof pages.hasRouteKey === 'function' && value.snapshots instanceof Map &&
    value.tabPersistenceStates instanceof Map;
}

export function findBrowser() {
  let manager, pending;
  async function discover() {
    for (const script of document.scripts) {
      if (script.type !== 'module' || !script.src) continue;
      const url = new URL(script.src);
      if (location.protocol === 'app:' ? !script.src.startsWith('app://-/') :
          url.origin !== location.origin || !/^https?:$/.test(url.protocol)) continue;
      const cache = moduleCache(await import(script.src));
      if (!cache) continue;
      for (const module of Object.values(cache)) {
        const exported = module && Object.getOwnPropertyDescriptor(module, 'exports')?.value;
        if (browserManager(exported)) return exported;
        if (!exported || typeof exported !== 'object') continue;
        for (const name of Object.keys(exported)) {
          try {
            // ESM 的实时导出可能是 getter，跳过尚未完成初始化的循环依赖。
            const value = exported[name];
            if (browserManager(value)) return value;
          } catch {}
        }
      }
    }
  }
  return async () => {
    if (manager) return manager;
    pending ??= discover().finally(() => { pending = undefined; });
    return manager = await pending;
  };
}

export function routeKey(conversationId, browserTabId) {
  return conversationId + '\0' + browserTabId;
}

// 面板的标签 ID 可能在不同会话复用，因此只在归属唯一时回退到持久化记录。
export function panelRoute(manager, tabId) {
  if (!tabId || !manager) return;
  const matches = [];
  for (const [key, data] of manager.tabPersistenceStates) {
    const [conversationId, browserTabId] = key.split('\0');
    if (tabId !== browserTabId) continue;
    const host = manager.pages.getHost(conversationId, browserTabId);
    const tab = { conversationId, browserTabId, storage: data.browserStorageId };
    if (host?.state?.isVisible && !host.isDisposed) return tab;
    matches.push(tab);
  }
  if (matches.length === 1) return matches[0];
}
