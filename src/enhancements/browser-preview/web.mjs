import { findBrowser } from './adapter.mjs';
import { browserPanel } from './panel.mjs';

// 面板订阅跟随网页开关，未打开浏览器时不查找桌面模块。
export default function create({ settings, getClientId }) {
  const panel = browserPanel(findBrowser(), getClientId);
  const update = value => panel.update(value.enhancements?.browserPreview);
  return {
    start() { update(settings); },
    update,
    // 原生切换消息可能先于地址栏变化。
    observe(message) {
      if (['new-chat','new-quick-chat','navigate-to-route'].includes(message?.type)) panel.leave();
    },
    render: panel.render,
    dispose: panel.dispose
  };
}
