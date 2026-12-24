import { t } from './i18n.mjs';

// 在宿主提供的启动状态区域显示文案，避免首次下载大模块时只有一张空白页。
// 直接复用原生占位节点。宿主开始渲染后，节点与重试按钮一起移除。
export function startupStatus(doc = document) {
  let delay, retry, stopped = false, text, button;
  function render() {
    if (stopped || doc.readyState === 'loading') return;
    doc.removeEventListener('readystatechange', render);
    const marker = doc.querySelector('[data-startup-surface]');
    const status = marker?.parentElement?.querySelector('[role="status"][hidden]');
    if (!status || status.textContent.trim()) return;
    delay = setTimeout(() => {
      if (!status.isConnected || !status.hidden || status.textContent.trim()) return;
      text = doc.createElement('span');
      text.textContent = t('browser.connection.loadingApp');
      status.append(text);
      status.hidden = false;
      retry = setTimeout(() => {
        if (!text.isConnected || status.hidden) return;
        text.textContent = t('browser.connection.slowStart');
        button = doc.createElement('button');
        button.type = 'button';
        button.textContent = t('browser.connection.reload');
        button.style.cssText = 'display:block;margin:12px auto;padding:8px 18px;border:1px solid currentColor;border-radius:20px;cursor:pointer;color:inherit;background:transparent;font:inherit;pointer-events:auto';
        button.onclick = () => doc.location.reload();
        status.append(button);
      }, 30000);
    }, 700);
  }
  if (doc.readyState === 'loading') doc.addEventListener('readystatechange', render);
  else if (doc.readyState === 'interactive') render();
  return () => {
    stopped = true;
    clearTimeout(delay);
    clearTimeout(retry);
    doc.removeEventListener('readystatechange', render);
    text?.remove();
    button?.remove();
  };
}
