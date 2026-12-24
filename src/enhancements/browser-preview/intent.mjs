// 原生窗口会恢复右侧标签，只有当前网页收到的操作才算本次允许打开。
const toggle = 'button[data-app-shell-workspace-layout-toggle="main"][aria-pressed]';
const panel = '[data-app-shell-tab-panel-controller="right"]';
const preview = panel + ':is([data-tab-id^="file:"],[data-tab-id^="browser:"]),' +
  panel + ' [data-browser-sidebar-address-input]';
const inactive = '[data-app-shell-active-page="false"], [inert], [aria-hidden="true"]';
const navigation = '[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id],' +
  '[data-sidebar-destination="new-chat"],[data-app-action-sidebar-project-create]';

export function previewAction(event) {
  if (!event.isTrusted || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target;
  if (!target?.closest || target.closest('[aria-disabled="true"],[disabled],[data-disabled]')) return;
  if (target.closest(navigation)) return 'leave';
  const button = target.closest(toggle);
  if (button) return button.getAttribute('aria-pressed') === 'true' ? 'close' : 'open';
  if (target.closest('[data-file-reference],[data-app-shell-tab-strip-controller="right"] [role="tab"],' +
      '[data-app-shell-workspace-layout-toggle="right-panel"],[data-browser-sidebar-trigger]')) return 'open';
  const link = target.closest('a[href],[role="link"]');
  if (link && !link.closest('[data-app-shell-page-sidebar]') && !link.hasAttribute('download') &&
      /^(https?:|file:|\/|\.\.?\/)/i.test(link.getAttribute('href') ?? '')) return 'open';
  // 某些版本的工具栏和文件树没有专用标记，兼容其菜单动作与键盘触发的 click。
  const item = target.closest('button,[role="menuitem"],[role="treeitem"]');
  if (item?.matches('[role="treeitem"][aria-selected]:not([aria-expanded])')) return 'open';
  const label = item?.getAttribute('aria-label') ?? (item?.matches('[role="menuitem"]') ? item.textContent : '');
  if (/^(?:(?:open |show |new )?(?:browser|preview|file|browser tab)|open in browser|(?:打开|显示|新建)?(?:浏览器|预览|文件|浏览器标签页)|在浏览器中打开)$/i.test(label?.trim())) return 'open';
}

// 授权不持久化。等待原生异步挂载时有短暂的有效期，关闭、切换会话立即撤销。
export function previewIntent() {
  let owner, until = 0;
  function reset() { owner = undefined; until = 0; }
  return {
    reset,
    action(kind, route, now) {
      if (kind === 'leave' || kind === 'close') reset();
      if (kind === 'open' && (owner !== route || until !== Infinity)) {
        owner = route;
        until = now + 4500;
      }
    },
    allowed(route, expanded, now) {
      if (route !== owner || now >= until || (until === Infinity && expanded === false)) reset();
      else if (expanded) until = Infinity;
      return owner !== undefined && expanded === true;
    }
  };
}

export function previewGate(changed) {
  const intent = previewIntent();
  const route = () => location.pathname + '\n' + (history.state?.ocRoute ?? '');
  const style = document.createElement('style');
  style.dataset.ocFeature = 'preview-intent';
  // 原生收起前只遮住被动恢复的预览，聊天区和其他工具沿用各自样式。
  style.textContent = 'html:not([data-oc-preview-requested]) aside[data-app-shell-focus-area="right-panel"]:has(' +
    preview + '){visibility:hidden!important;pointer-events:none!important}';
  document.head.append(style);
  let watched, closing, disposed = false;
  const observer = new MutationObserver(() => { check(); changed(); });
  function mark(allowed) {
    document.documentElement.toggleAttribute('data-oc-preview-requested', allowed);
  }
  function active(selector) {
    return [...document.querySelectorAll(selector)].find(node => !node.closest(inactive));
  }
  function check() {
    if (disposed) return false;
    const button = active(toggle);
    if (button !== watched) {
      observer.disconnect();
      watched = button;
      if (!button) closing = undefined;
      if (button) observer.observe(button, { attributes:true, attributeFilter:['aria-pressed'] });
    }
    const expanded = button ? button.getAttribute('aria-pressed') === 'true' : undefined;
    const allow = intent.allowed(route(), expanded ?? (active(panel) ? true : undefined), performance.now());
    mark(allow);
    if (expanded !== true || allow) closing = undefined;
    else if (button !== closing && !button.disabled && active(preview)) {
      // 通过原生开关收起，保留原标签和文件编辑状态，不创建新标签。
      closing = button;
      button.click();
    }
    return allow;
  }
  function action(event) {
    const kind = previewAction(event);
    if (!kind) return;
    intent.action(kind, route(), performance.now());
    if (kind === 'close') closing = event.target.closest(toggle);
    mark(kind === 'open');
    changed();
  }
  function clear() {
    intent.reset();
    mark(false);
    changed();
  }
  window.addEventListener('click', action, true);
  window.addEventListener('popstate', clear);
  window.addEventListener('pagehide', clear);
  return {
    check, clear,
    dispose() {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('click', action, true);
      window.removeEventListener('popstate', clear);
      window.removeEventListener('pagehide', clear);
      mark(false);
      style.remove();
    }
  };
}
