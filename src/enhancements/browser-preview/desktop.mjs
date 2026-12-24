import { routeKey } from './adapter.mjs';

const storageId = /^browser:[0-9a-f-]{36}$/i;
const supported = url => typeof url === 'string' && /^(https?:\/\/|file:\/\/)/i.test(url);

// 不创建新的导航请求。只有官方已接受的网页路由才能获取真实的 Electron 视图。
export function desktopPreview(discover) {
  const registrations = new Map();
  let enabled = false;

  function register(client, request) {
    if (!enabled || typeof request?.conversationId !== 'string' ||
        typeof request.browserTabId !== 'string') return false;
    const key = routeKey(request.conversationId, request.browserTabId);
    const routes = registrations.get(client) ?? new Map();
    registrations.set(client, routes);
    if (!routes.has(key) && routes.size >= 128) routes.delete(routes.keys().next().value);
    const storage = request.pagePersistence?.browserStorageId;
    routes.set(key, storageId.test(storage) ? storage : routes.get(key));
    return true;
  }

  async function resolve({ client, conversationId: c, browserTabId: t, storage, width, height, contents }) {
    if (!enabled || !c || !t || c.includes('\0') || t.includes('\0')) return;
    const manager = await discover();
    const key = routeKey(c, t);
    const state = manager?.snapshots.get(key);
    if (!enabled || state?.tabType !== 'web' || !supported(state.url)) return;
    const pages = manager.pages;
    let host = pages.getHost(c, t);
    if (!host && contents == null && !pages.hasRouteKey(key)) {
      // 恢复时以本机持久化记录为准。新标签的存储编号来自浏览器的原生注册。
      const registered = registrations.get(client)?.get(key);
      const existing = manager.tabPersistenceStates.get(key)?.browserStorageId;
      const id = registered ?? existing ?? storage;
      if (!storageId.test(id)) return;
      if (id !== existing) {
        for (const [other, data] of manager.tabPersistenceStates)
          if (other !== key && data.browserStorageId === id) return;
        manager.setPersistentBrowserStorageId(c, t, id);
      }
      host = pages.getWebview(c, t, state.url);
      host.sync({
        isVisible: false, shouldPaint: false, scale: 1,
        bounds: { x: 0, y: 0, width, height }
      }, { current: null });
    }
    const view = host?.webview;
    if (!view || host.isDisposed || !host.isRegistered || !view.isConnected ||
        view.dataset.browserSidebarConversationId !== c || view.dataset.browserSidebarBrowserTabId !== t)
      return;
    // 由自动浏览任务控制尺寸时，不覆盖该任务的设备模拟。
    if (host.isBrowserUseActive || host.isAwaitingWindowTransfer?.())
      return { busy: true };
    const id = view.getWebContentsId();
    const url = view.getURL();
    if (!supported(url) || !id || (contents != null && contents !== id)) return;
    // 原生缩略图在导航时反复短暂截图，保持当前连接，避免一次缩略图触发整套重连。
    const result = { contents: id, url, snapshot: state, capturing: !!host.isTabCaptureActive };
    if (contents == null) {
      // 两个相同网址也会有独立的导航记录。只读取固定字段，不执行来自网页的脚本。
      result.identity = await view.executeJavaScript('[navigation.currentEntry?.key,performance.timeOrigin]');
      if (host.isDisposed || view.getWebContentsId() !== id || view.getURL() !== url) return;
    }
    return result;
  }

  return {
    update(settings) {
      enabled = !!settings.enhancements?.browserPreview;
      if (!enabled) registrations.clear();
    },
    host: {
      browserPreviewEnabled: () => enabled,
      registerBrowserPreview: register,
      releaseBrowserPreview: client => registrations.delete(client),
      resolveBrowserPreview: resolve
    },
    dispose() {
      enabled = false;
      registrations.clear();
    }
  };
}
