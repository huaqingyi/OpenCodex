import { currentThreads } from './reader.mjs';
import { isUsageId } from '../shared/threads.mjs';

// 独立窗口的本地路由和当前选中项都是有效的占用信号。没有可核验的宿主时禁止释放。
export function hostBusy(id) {
  const peers = globalThis.__ocRpc?.inspect?.();
  if (!peers?.live || peers.nativeBroken || peers.clients !== 0 || peers.waiting !== 0) return true;
  if (!globalThis.document?.body || !globalThis.location) return true;
  const target = id.toLowerCase();
  if ((location.pathname + location.hash + location.search).toLowerCase().includes(target)) return true;
  for (const node of document.querySelectorAll('[data-app-action-sidebar-thread-active="true"]')) {
    const selected = node.dataset.appActionSidebarThreadId?.replace(/^local:/,'');
    if (!selected || selected.toLowerCase() === target) return true;
  }
  return false;
}

// 只查首条即可判断是否仍有待处理工作。未知响应、分页未结束和接口错误均不能视为空闲。
function emptyPage(page) {
  return Array.isArray(page?.data) && page.data.length === 0 && page.nextCursor == null;
}

async function workState(request, threadId) {
  const [queue, terminals, target] = await Promise.all([
    request('thread/queue/list', {threadId, limit:1}),
    request('thread/backgroundTerminals/list', {threadId, limit:1}),
    request('thread/goal/get', {threadId})
  ]);
  if (!emptyPage(queue)) return 'queued';
  if (!emptyPage(terminals)) return 'terminal';
  if (target?.goal !== null && !(target?.goal?.threadId === threadId && target.goal.status === 'complete')) return 'goal';
}

// 手动交接和网页退出后的自动回收使用相同的本机检查。绝不替其他实例退订。
export function idleRelease(forHost, busy = hostBusy) {
  const pending = new Set();
  return async (id, automatic = false, expiresAt = Infinity) => {
    if (typeof id !== 'string' || !isUsageId(id) || !forHost || pending.has(id) || busy(id)) return 'busy';
    // 自动回收在网关的短握手保护期内完成。宿主忙碌时让位给新网页，下次再试。
    const deadline = performance.now() + (automatic ? 900 : 7500);
    pending.add(id);
    try {
      const local = forHost('local');
      const request = (method, params) => {
        const left = Math.floor(Math.min(deadline - performance.now(), expiresAt - Date.now()));
        if (left < 1) throw Error('Idle check expired');
        return local.sendRequest(method, params, {timeoutMs:Math.min(2500, left)});
      };
      const state = async () => {
        const result = await request('thread/list', { ...currentThreads, includedThreadIds:[id], limit:1 });
        const thread = result?.data?.find(t => t.id === id && !t.ephemeral);
        if (!thread || thread.status?.type === 'notLoaded') return 'unavailable';
        return thread.status?.type === 'idle' ? 'idle' : 'busy';
      };
      const [loaded, initial] = await Promise.all([request('thread/loaded/list', {}), state()]);
      if (!Array.isArray(loaded?.data) || !loaded.data.includes(id)) return 'unavailable';
      if (initial !== 'idle') return initial;
      const reason = await workState(request, id);
      if (reason) return reason;
      // 等待任务查询期间可能切换账号、开始执行或在桌面打开会话，退订前最后一次复查。
      const final = await state();
      if (final !== 'idle') return final;
      if (busy(id) || forHost('local') !== local) return 'busy';
      const response = await request('thread/unsubscribe', {threadId:id});
      return response?.status === 'unsubscribed' ? 'unsubscribed' : 'unavailable';
    } catch { return 'retry'; }
    finally { pending.delete(id); }
  };
}
