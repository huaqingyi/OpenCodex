import { previewLinks } from './links.mjs';

// 移动端的长按菜单先处理事件，普通点按再进入预览。
export default function create({ settings }) {
  return previewLinks(settings);
}
