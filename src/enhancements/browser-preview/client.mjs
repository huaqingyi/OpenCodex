import { findBrowser } from './adapter.mjs';
import { desktopPreview } from './desktop.mjs';

// 桌面挂载在首次打开预览时再查找浏览器模块。
export default function create() {
  return desktopPreview(findBrowser());
}
