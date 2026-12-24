import { createReader } from './reader.mjs';

// 只复用已识别的桌面实例，保留原始管理器的方法绑定。
export default function historyClient({ objects, remember }) {
  const manager = objects.find(obj => Object.hasOwn(obj, 'forHost') &&
    typeof obj.forHost === 'function' && typeof obj.collectAppStateSnapshot === 'function');
  if (manager) remember?.(manager);
  return { host: { readHistory: createReader(manager?.forHost.bind(manager)) } };
}
