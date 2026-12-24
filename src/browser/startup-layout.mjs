import { isUsageId } from '../enhancements/shared/threads.mjs';

// 最近会话总是打开原生聊天。历史页只供主动查阅和确认被其他窗口占用的会话使用。
export function recentChatUrl(row) {
  return typeof row?.id === 'string' && isUsageId(row.id) ? '/c/' + row.id : null;
}

// WebKit 上桌面启动占位可能一直让根节点处于 inert，导致网页也在等待。
// 在页面解析完毕、原生模块执行前只移走空的启动占位，绝不改写已挂载界面的交互状态。
export function useWebLoader(panel, options) {
  const parsed = () => {
    if (document.readyState !== 'interactive' || !panel.isConnected) return;
    const root = document.getElementById('root');
    const loader = root?.firstElementChild;
    if (!root || root.childElementCount !== 1 || root.inert ||
        !loader?.matches('.startup-loader:not(.desktop-switch-loader)') ||
        !loader.querySelector('[data-startup-surface]') ||
        loader.querySelector('button,input,textarea,[role=dialog],[role=alert]')) return;
    loader.remove();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('readystatechange', parsed, { ...options, once: true });
  } else parsed();
}

// 桌面恢复的右侧页面可能覆盖窄屏会话。只在首屏、用户未自行切换时收起一次。
export function startupLayout(path, options) {
  let settled = false;
  const choice = event => {
    if (event.isTrusted && event.target.closest?.('[data-app-shell-workspace-layout-toggle], [data-app-shell-tab-panel-controller]')) settled = true;
  };
  document.addEventListener('click', choice, { ...options, capture: true });
  return () => {
    if (settled || location.pathname !== path || innerWidth >= 768 ||
        globalThis.__ocSettings?.enhancements?.mobileOptimization !== true ||
        new URLSearchParams(location.search).has('oc_path')) return;
    const pane = document.querySelector('[data-app-shell-tab-panel-controller="right"]');
    const area = pane?.getBoundingClientRect();
    if (!area || area.width < innerWidth * .9 || area.height < innerHeight * .5 ||
        area.right < innerWidth * .9 || area.left > innerWidth * .1) return;
    const toggle = document.querySelector('button[data-app-shell-workspace-layout-toggle="main"][aria-pressed="true"]:enabled');
    if (!toggle?.getBoundingClientRect().width) return;
    settled = true;
    toggle.click();
  };
}

// 隐藏的编辑器、卸载中的旧页面和移至视口外的整列都不能代表手机已可输入。
export function inView(node) {
  if (!node) return false;
  const r = node.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth &&
    r.bottom > 0 && r.top < innerHeight && !node.closest('[inert],[hidden],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== 'hidden';
}

// 侧栏可能有多个同步副本，右侧子会话也可能显示独立的输入框。
// 身份缺失时保留手动复制，避免把草稿交给错误的会话。
export function matchesThread(path, editor) {
  if (location.pathname !== path || new URLSearchParams(location.search).has('oc_path') ||
      editor?.closest('[data-app-shell-tab-panel-controller="right"],[data-rail-chat-transcript]')) return false;
  const selected = Array.from(document.querySelectorAll('[data-app-action-sidebar-thread-active="true"]'));
  const expected = path.match(/^\/c\/([\da-f-]{36})$/i)?.[1];
  if (!expected) return (path === '/' || path === '/index.html') && !selected.length &&
    !document.querySelector('[data-turn-transcript],[data-history-message-id],[data-user-message-bubble]');
  if (!selected.length) return false;
  return selected.every(row => {
    const { appActionSidebarThreadId: id, appActionSidebarThreadHostId: host } = row.dataset;
    return (!host || host === 'local') && id?.replace(/^local:/, '').toLowerCase() === expected.toLowerCase();
  });
}
