import { readingLinks } from './links.mjs';

// 仅网页需要处理其他写入窗口和手机只读入口。
export default function historyWeb({settings}) {
  const links = readingLinks();
  return {
    start() { links.update(settings); },
    update: links.update,
    dispose: links.dispose
  };
}
