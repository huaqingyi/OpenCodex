import { routeKey } from './adapter.mjs';
import { previewSurfaces } from './surfaces.mjs';

const storageId = /^browser:[0-9a-f-]{36}$/i;
const supported = url => typeof url === 'string' && /^(https?:\/\/|file:\/\/)/i.test(url);

// 不创建新的导航请求。只有官方已接受的网页路由才能获取真实的 Electron 视图。
export function desktopPreview(discover) {
  const registrations = new Map();
  const surfaces = previewSurfaces();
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

  async function resolve({ client, conversationId: c, browserTabId: t, storage, width, height, contents, identify, lease }) {
    if (!enabled || !c || !t || c.includes('\0') || t.includes('\0')) return;
    const manager = await discover();
    const key = routeKey(c, t);
    const state = manager?.snapshots.get(key);
    if (!enabled || !manager) return;
    if (state?.tabType !== 'web' || !supported(state.url))
      return lease ? { reason: 'missing' } : undefined;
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
      surfaces.track(manager, host, c, t);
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
    if (host.isAwaitingWindowTransfer?.()) return { reason: 'transfer' };
    const id = view.getWebContentsId();
    const url = view.getURL();
    if (!supported(url) || !id || (contents != null && contents !== id)) return;
    // 先取得内容编号，网关拿到独占租约后才能保持绘制。旁观自动化任务时不改变其视口。
    if (lease && contents == null) return { contents: id };
    if (lease && !surfaces.bind(lease,client,manager,host,key)) return;
    const result = { contents: id, url, snapshot: state,
      busy: !!host.isBrowserUseActive, capturing: lease ? !!manager.tabCaptureActiveKeys?.has(key) : !!host.isTabCaptureActive };
    if (contents == null || identify) {
      // 导航后重新接入也要检查原来的内容编号，不能借重试创建新标签。
      // 两个相同网址也会有独立的导航记录。只读取固定字段，不执行来自网页的脚本。
      result.identity = await view.executeJavaScript('[navigation.currentEntry?.key,performance.timeOrigin]');
      if (!enabled || host.isDisposed || pages.getHost(c,t) !== host ||
          view.getWebContentsId() !== id || view.getURL() !== url) return;
    }
    return result;
  }

  return {
    update(settings) {
      enabled = !!settings.enhancements?.browserPreview;
      if (!enabled) {
        registrations.clear();
        surfaces.dispose();
      }
    },
    host: {
      browserPreviewEnabled: () => enabled,
      browserPreviewWatching: (client, request) => surfaces.blocks(client,
        routeKey(request?.conversationId, request?.browserTabId)),
      registerBrowserPreview: register,
      endBrowserPreview: id => surfaces.release(id),
      releaseBrowserPreview(client) {
        registrations.delete(client);
        surfaces.releaseClient(client);
      },
      resolveBrowserPreview: resolve
    },
    dispose() {
      enabled = false;
      registrations.clear();
      surfaces.dispose();
    }
  };
}
