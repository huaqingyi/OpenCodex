import { historyTail } from './tail.mjs';
import { createReader } from './reader.mjs';
import { hostBusy, idleRelease } from './release.mjs';

// 只复用已识别的桌面实例，保留原始管理器的方法绑定。
export default function historyClient({ objects, remember, scheduler }) {
  const manager = objects.find(obj => Object.hasOwn(obj, 'forHost') &&
    typeof obj.forHost === 'function' && typeof obj.collectAppStateSnapshot === 'function');
  if (manager) remember?.(manager);
  const tail = historyTail();
  let enabled = false;
  const release = idleRelease(manager?.forHost.bind(manager), id => !enabled || hostBusy(id));
  // 挂载卸载、功能关闭和登录退出时释放缓存。闲置页由宿主共用心跳回收。
  const timer = scheduler?.setInterval(tail.prune, 30000);
  return {
    host: {
      readHistory: createReader(manager?.forHost.bind(manager), tail),
      releaseIdleHistory: release,
      forgetHistory: scope => tail.forget(scope)
    },
    update(settings) {
      enabled = settings.enhancements.historyReader === true;
      if (!enabled) tail.clear();
    },
    dispose() { enabled = false; scheduler?.clear(timer); tail.clear(); }
  };
}
