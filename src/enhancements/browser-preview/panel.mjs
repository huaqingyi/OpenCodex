import { createI18n } from '../../i18n.mjs';
import { messages } from './i18n.mjs';
import { panelRoute, routeKey } from './adapter.mjs';
import { previewChannel, dimensions } from './channel.mjs';
import { previewTabs } from './tabs.mjs';
import { bindInput } from './input.mjs';
import { previewGate } from './intent.mjs';

const { t } = createI18n(messages);
const label = key => t('enhancements.browserPreview.' + key);
const address = '[data-browser-sidebar-address-input]';

// 只在已打开的网页内容区挂载，地址栏、标签、按钮和会话布局仍由原生界面管理。
function mount(viewport, manager, route, getClientId) {
  const root = document.createElement('div');
  root.dataset.ocBrowserPreview = route.browserTabId;
  root.style.cssText = 'position:absolute;inset:0;overflow:hidden;isolation:isolate';
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;outline:none;user-select:none';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', label('title'));
  const keyboard = document.createElement('textarea');
  keyboard.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:1px;padding:0;opacity:0;pointer-events:none;font-size:16px';
  keyboard.tabIndex = -1;
  keyboard.autocomplete = 'off';
  keyboard.autocapitalize = 'off';
  keyboard.spellcheck = false;
  keyboard.setAttribute('aria-label', label('input'));
  const notice = document.createElement('div');
  notice.style.cssText = 'position:absolute;inset:0;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;font-size:13px;background:var(--color-background-primary,Canvas);color:inherit';
  const message = document.createElement('span');
  message.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.style.cssText = 'cursor:pointer;text-decoration:underline;padding:8px';
  retry.textContent = label('retry');
  notice.append(message, retry);
  const badge = document.createElement('span');
  badge.style.cssText = 'position:absolute;bottom:8px;left:50%;transform:translateX(-50%);pointer-events:none;background:#18181bcc;color:white;font-size:12px;padding:5px 10px;border-radius:10px;white-space:nowrap';
  badge.textContent = label('watching');
  badge.hidden = true;
  // 网页端的空 webview 可能稍后挂载或重建。只让当前会话和标签的占位层穿透；
  // 样式归面板所有，切换标签或关闭预览时随根节点移除。
  const passthrough = document.createElement('style');
  const conversation = CSS.escape(route.conversationId);
  const tab = CSS.escape(route.browserTabId);
  passthrough.textContent = '[data-browser-sidebar-webview]:has(webview' +
    '[data-browser-sidebar-conversation-id="' + conversation + '"]' +
    '[data-browser-sidebar-browser-tab-id="' + tab + '"]){pointer-events:none!important}';
  root.append(passthrough, canvas, keyboard, badge, notice);
  viewport.append(root);
  const tabs = previewTabs(root, route.browserTabId);
  const input = bindInput(canvas, keyboard, event => channel.input(event));
  const controller = viewport.closest('[data-app-shell-tab-panel-controller]');
  // 只拦截本标签的地址栏和页面控件，标签栏仍可关闭或切换。
  const block = event => {
    if (badge.hidden || root.contains(event.target)) return;
    if (event.type === 'keydown' && (event.key === 'Escape' || event.key === 'Tab')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const guarded = ['click', 'pointerdown', 'keydown', 'beforeinput'];
  for (const name of guarded) controller?.addEventListener(name, block, true);
  const channel = previewChannel({
    canvas, route, getClientId, focus: input.focus,
    mode(watching) {
      // 仅当前预览暂停交互。旁观时保留桌面任务的画面比例。
      badge.hidden = !watching;
      canvas.style.objectFit = watching ? 'contain' : 'fill';
      canvas.inert = keyboard.disabled = watching;
      if (watching) keyboard.blur();
    },
    status(name, allowRetry) {
      notice.style.display = name ? 'flex' : 'none';
      retry.hidden = !allowRetry;
      message.textContent = name ? label(name) : '';
      canvas.style.visibility = name ? 'hidden' : 'visible';
    },
    snapshot(state) {
      if (root.isConnected) manager.setSnapshot(route.conversationId, route.browserTabId, state);
    }
  });
  retry.onclick = channel.reconnect;
  return {
    key: routeKey(route.conversationId, route.browserTabId), viewport, root, tabs,
    dispose() {
      for (const name of guarded) controller?.removeEventListener(name, block, true);
      tabs.dispose();
      channel.dispose();
      input.dispose();
      root.remove();
      canvas.width = canvas.height = 0;
    }
  };
}

export function browserPanel(discover, getClientId) {
  let active, enabled = false, manager, pending, unsubscribe, retry, frame, gate;
  function clear() {
    active?.dispose();
    active = undefined;
  }
  function schedule() {
    if (enabled && !document.hidden) frame ??= requestAnimationFrame(refresh);
  }
  function refresh() {
    frame = undefined;
    if (!enabled || document.hidden || !gate.check()) return clear();
    const inputs = document.querySelectorAll(address);
    for (const input of inputs) {
      const panel = input.closest('[data-app-shell-tab-panel-controller][data-tab-id]');
      const viewport = panel?.querySelector('[data-app-shell-pane-content-viewport]');
      if (!viewport || !dimensions(viewport) || panel.closest('[aria-hidden="true"],[inert]')) continue;
      if (!manager) {
        if (pending || retry !== undefined) return clear();
        const again = () => {
          if (enabled) retry = setTimeout(() => { retry = undefined; schedule(); }, 1000);
        };
        pending = discover().then(value => {
          if (!enabled) return;
          if (value) {
            manager = value;
            unsubscribe = manager.subscribe?.(schedule);
            schedule();
          } else again();
        }).catch(again).finally(() => { pending = undefined; });
        return clear();
      }
      const route = panelRoute(manager, panel.dataset.tabId);
      if (!route) continue;
      const key = routeKey(route.conversationId, route.browserTabId);
      const url = manager.snapshots.get(key)?.url || manager.submissions?.get(key)?.address?.url || input.value;
      if (!/^(https?:|file:)/i.test(url ?? '') && active?.key !== key) continue;
      if (active?.key === key && active.viewport === viewport && active.root.isConnected) return active.tabs.refresh();
      clear();
      active = mount(viewport, manager, route, getClientId);
      return;
    }
    clear();
  }
  function visibility() {
    if (document.hidden) clear();
    else schedule();
  }
  function stop() {
    if (!enabled) return;
    enabled = false;
    gate.dispose();
    gate = undefined;
    clear();
    clearTimeout(retry);
    retry = undefined;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    unsubscribe?.();
    unsubscribe = manager = undefined;
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', clear);
    window.removeEventListener('pageshow', schedule);
    window.removeEventListener('resize', schedule);
  }
  return {
    update(next) {
      if (!next) return stop();
      if (enabled) return;
      enabled = true;
      gate = previewGate(schedule);
      document.addEventListener('visibilitychange', visibility);
      window.addEventListener('pagehide', clear);
      window.addEventListener('pageshow', schedule);
      window.addEventListener('resize', schedule);
      schedule();
    },
    leave() { gate?.clear(); clear(); },
    render: schedule,
    dispose: stop
  };
}
