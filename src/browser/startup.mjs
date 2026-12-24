import { phoneGestures } from './phone-gestures.mjs';
import { useWebLoader } from './startup-layout.mjs';

// 在原生模块开始执行前安装手势约束。直链不读历史，也不操作侧栏、焦点或输入框。
phoneGestures();
useWebLoader();

// 沿用宿主的模块 URL，尽早并行获取主模块，避免重复下载。
const url = document.querySelector('meta[name="codex-primary-runtime-preload"]')?.content;
if (/^\/oc\/modules\/[a-f0-9]{16}\/assets\/(?:async\/)?[\w.-]+\.js$/.test(url)) {
  const link = document.createElement('link');
  link.rel = 'modulepreload';
  link.href = url;
  document.head.append(link);
}
