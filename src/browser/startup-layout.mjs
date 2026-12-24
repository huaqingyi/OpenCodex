// 桌面窗口的启动动画依赖原生交接事件，网页没有该事件，WebKit 会一直隐藏正文。
// 只在模块执行前移出静态占位，复用原图标直到原生根节点挂载首个元素。
export function useWebLoader(doc = document) {
  const parsed = () => {
    if (doc.readyState !== 'interactive') return;
    const root = doc.getElementById('root');
    const loader = root?.firstElementChild;
    if (!root || root.childElementCount !== 1 || root.inert ||
        !loader?.matches('.startup-loader:not(.desktop-switch-loader)') ||
        !loader.querySelector('[data-startup-surface]') ||
        loader.querySelector('button,input,textarea,[role=dialog],[role=alert]')) return;
    root.before(loader);
    const observer = new MutationObserver(() => {
      if (!root.childElementCount) return;
      observer.disconnect();
      loader.remove();
    });
    observer.observe(root, {childList:true});
  };
  if (doc.readyState === 'loading') doc.addEventListener('readystatechange', parsed, {once:true});
  else parsed();
}
