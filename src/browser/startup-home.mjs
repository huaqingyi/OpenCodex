// 首页冷启动优先让用户选择最近会话。只记录当前标签页已完成加载的静态模块路径。
export function homeModules(panel, label, path, preview, options, render) {
  const button = panel.querySelector('[data-open-workspace]');
  let pending = false;
  const runtime = document.querySelector('meta[name="codex-primary-runtime-preload"]')?.content;
  const key = 'oc.loaded.runtime';
  function warm() {
    try { return runtime && sessionStorage.getItem(key) === runtime; }
    catch { return false; }
  }
  function remember() {
    try {
      if (/^\/oc\/modules\/[a-f0-9]{16}\/assets\/async\/\d+\.[a-f0-9]{10}\.js$/.test(runtime))
        sessionStorage.setItem(key, runtime);
    } catch { /* 禁用浏览器存储时仍可直接进入。 */ }
  }
  async function start() {
    if (!document.querySelector('meta[name="oc-home-modules"]')) return;
    const draft = panel.querySelector('[data-draft]');
    const parsed = document.readyState !== 'loading' ? Promise.resolve() :
      new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    // 与首批列表同时显示按钮，避免 DOMContentLoaded 之后新增一行挤动点按目标。
    if (innerWidth < 768 && !warm() && path === location.pathname && !location.search &&
        preview.querySelector('a') && document.activeElement !== draft && !draft.value) {
      pending = true;
      panel.dataset.picking = '';
      button.hidden = false;
      button.textContent = label('立即打开完整界面', 'Open the full app now');
      render();
      await new Promise(resolve => {
        const timer = setTimeout(resume, 2400);
        function resume() {
          clearTimeout(timer);
          button.removeEventListener('click', resume);
          draft.removeEventListener('focus', resume);
          options.signal.removeEventListener('abort', resume);
          resolve();
        }
        button.addEventListener('click', resume);
        draft.addEventListener('focus', resume);
        options.signal.addEventListener('abort', resume, { once: true });
      });
      button.hidden = true;
      pending = false;
      render();
    }
    // 桥接脚本和模板就绪后按原始顺序加载。选择其他页面时不再启动旧页面。
    await parsed;
    const template = document.querySelector('template[data-oc-home-modules]');
    if (!template || options.signal.aborted) return;
    // 模块保持原始 URL、相对导入、执行顺序和文档中的可发现性。
    const fragment = document.createDocumentFragment();
    for (const source of template.content.querySelectorAll('script[type=module]')) {
      const script = document.createElement('script');
      script.type = 'module';
      script.async = false;
      script.src = source.src;
      fragment.append(script);
    }
    template.replaceWith(fragment);
    performance.mark?.('oc-home-start');
    render();
  }
  return { start, remember, waiting: () => pending };
}
