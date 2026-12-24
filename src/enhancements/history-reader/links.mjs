import { isUsageId } from '../shared/threads.mjs';
import { locale } from '../../i18n.mjs';

const rowSelector = '[data-app-action-sidebar-thread-id]';
const label = (zh,en) => locale().startsWith('zh') ? zh : en;
export function localThread(row) {
  const data = row?.dataset;
  const id = data?.appActionSidebarThreadId?.replace(/^local:/,'');
  if (data?.appActionSidebarThreadHostId && data.appActionSidebarThreadHostId !== 'local') return;
  if (isUsageId(id)) return id.toLowerCase();
}

// 对已知被别处占用的行提供明确提示。只核对实际侧栏项目，优先检查交互中的会话，
// 不在正文每次变化时扫描侧栏。原生设置、归档、菜单与修饰键行为保持不变。
export function readingLinks() {
  let enabled = false, request, checked = -Infinity;
  const occupied = new Set(), checkedIds = new Set();
  let queued;
  const labels = new Map();
  function reset() {
    for (const badge of labels.values()) badge.remove();
    labels.clear();
  }
  function mark() {
    for (const [row, badge] of labels) {
      if (!row.isConnected || !occupied.has(localThread(row)) || !badge.isConnected) {
        badge.remove();
        labels.delete(row);
      }
    }
    if (!occupied.size) return;
    for (const row of document.querySelectorAll(rowSelector)) {
      if (labels.has(row) || !occupied.has(localThread(row))) continue;
      const badge = document.createElement('span');
      badge.dataset.ocReadingLink = '';
      badge.textContent = label('只读', 'Read only');
      badge.title = label('其他窗口正在使用，点按查看最新消息', 'Open elsewhere. Tap to read the latest messages');
      badge.style.cssText = 'flex:none;font-size:11px;margin-inline:4px;color:inherit;opacity:.72;white-space:nowrap';
      row.append(badge);
      labels.set(row,badge);
    }
  }
  async function check(id) {
    if (!enabled || document.hidden) return;
    if (request) {
      if (id && !checkedIds.has(id)) queued = id;
      return;
    }
    if (performance.now() - checked < 20000 && (!id || checkedIds.has(id))) { mark(); return; }
    const ids = new Set(id ? [id] : []);
    for (const row of document.querySelectorAll(rowSelector)) {
      const value = localThread(row);
      if (value) ids.add(value);
      if (ids.size >= 100) break;
    }
    if (!ids.size) return;
    const current = request = new AbortController();
    const timer = setTimeout(() => current.abort(),6000);
    try {
      const response = await fetch('/oc/history/read', {
        method:'POST', credentials:'same-origin', cache:'no-store', priority:'low',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({threadIds:[...ids]}),signal:current.signal
      });
      if (!response.ok) return;
      const data = await response.json();
      // 失败或过期的响应不能清除之前核实过的占用标记。
      if (request !== current || !enabled || !Array.isArray(data?.threads)) return;
      checked = performance.now();
      checkedIds.clear();
      occupied.clear();
      for (const id of ids) checkedIds.add(id);
      for (const thread of data.threads ?? []) if (thread.otherWriter && ids.has(thread.id)) occupied.add(thread.id);
      mark();
    } catch { /* 未知状态由原生会话处理。 */ }
    finally {
      clearTimeout(timer);
      if (request === current) {
        request = undefined;
        const next = queued;
        queued = undefined;
        if (next && !checkedIds.has(next)) void check(next);
      }
    }
  }
  function visible() {
    if (!document.hidden && enabled) {
      checked = -Infinity;
      void check();
    }
  }
  function focus(event) {
    if (!event.target.closest?.(rowSelector + ',[aria-controls="app-shell-sidebar"],[data-app-shell-sidebar-trigger]')) return;
    const id = localThread(event.target.closest(rowSelector));
    if (performance.now() - checked >= 20000 || (id && !checkedIds.has(id))) void check(id);
    else if (occupied.has(id) && !labels.has(event.target.closest(rowSelector))) mark();
  }
  function navigate(event) {
    if (event.defaultPrevented || event.button || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const row = event.target.closest?.(rowSelector);
    const id = localThread(row);
    if (!id || !occupied.has(id)) return;
    const inner = event.target.closest('button, [role=button], [aria-haspopup], [data-sidebar-archive-thread-id]');
    if (inner && inner !== row && row.contains(inner)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // 侧栏缓存只负责标记。点击时由直链重新检查，原窗口刚释放即可直接续写。
    const url = '/c/' + id;
    // 当前页面有草稿时保留原标签页，避免只读导航打断正在编辑的内容。
    const editor = document.querySelector('[data-codex-composer-root] [contenteditable=true]');
    if (editor?.textContent?.trim() || editor?.querySelector('[contenteditable=false],img,video') ||
        document.querySelector('[data-oc-boot] [data-draft]')?.value?.trim()) {
      window.open(url, '_blank', 'noopener');
    } else location.assign(url);
  }
  function dispose() {
    enabled = false;
    request?.abort();
    request = undefined;
    checked = -Infinity;
    queued = undefined;
    checkedIds.clear();
    occupied.clear();
    reset();
    document.removeEventListener('visibilitychange', visible);
    document.removeEventListener('pointerdown', focus, true);
    document.removeEventListener('pointerover', focus, true);
    document.removeEventListener('focusin', focus, true);
    document.removeEventListener('click', navigate, true);
  }
  return {
    update(settings) {
      const next = settings.enhancements?.historyReader === true;
      if (next === enabled) return;
      if (!next) return dispose();
      enabled = true;
      document.addEventListener('visibilitychange', visible);
      document.addEventListener('pointerdown', focus, true);
      document.addEventListener('pointerover', focus, true);
      document.addEventListener('focusin', focus, true);
      document.addEventListener('click', navigate, true);
      // 首屏概览已包含占用状态。完整界面稳定后再获取最新列表。
      Promise.resolve(globalThis.__ocStartup?.ready).then(() => { if (enabled) void check(); });
    },
    dispose
  };
}
