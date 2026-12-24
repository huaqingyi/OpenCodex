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

// 仅由用户明确操作触发。独立窗口不能替其他实例释放写锁，正在运行的会话不能退订。
export function idleRelease(forHost, busy = hostBusy) {
  const pending = new Set();
  return async id => {
    if (typeof id !== 'string' || !isUsageId(id) || !forHost || pending.has(id) || busy(id)) return 'busy';
    pending.add(id);
    try {
      const local = forHost('local');
      const request = (method, params) => local.sendRequest(method, params, {timeoutMs:2500});
      const loaded = await request('thread/loaded/list', {});
      if (!loaded?.data?.includes(id)) return 'unavailable';
      // 状态检查必须是退订前的最后一个异步步骤。只有当前账号可见的持久化闲置会话有资格。
      const result = await request('thread/list', { ...currentThreads, includedThreadIds:[id], limit:1 });
      const thread = result?.data?.find(t => t.id === id && !t.ephemeral);
      if (thread?.status?.type !== 'idle' || busy(id)) return 'busy';
      const response = await request('thread/unsubscribe', {threadId:id});
      return response?.status === 'unsubscribed' ? 'unsubscribed' : 'unavailable';
    } catch { return 'unavailable'; }
    finally { pending.delete(id); }
  };
}
