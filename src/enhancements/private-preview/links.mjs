// 不依赖客户端的链接节点层级。只接受显式回环地址，避免 URL 的缩写 IP 自动转换。
export function previewTarget(raw, ports) {
  if (typeof raw !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}(?:[/?#]|$)/i.test(raw)
    || /[\\\r\n\t]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    const port = Number(url.port);
    if (!ports?.includes(port) || url.pathname.startsWith('//') || url.pathname.startsWith('/.opencodex/')) return null;
    return { port, path: url.pathname + url.search + url.hash };
  } catch { return null; }
}

export function openPreview(target) {
  // 点击期间同步提交，避免 Safari 拦截异步弹出的标签页。地址栏与历史不记录授权票据。
  const form = document.createElement('form');
  form.action = '/oc/preview';
  form.method = 'post';
  form.target = '_blank';
  form.rel = 'noopener';
  form.hidden = true;
  for (const [name, value] of Object.entries(target)) {
    const input = document.createElement('input');
    Object.assign(input, { type: 'hidden', name, value: String(value) });
    form.append(input);
  }
  document.body.append(form);
  try { form.submit(); } finally { form.remove(); }
}

export function previewLinks(initial) {
  let settings = initial;
  const click = event => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || !settings.enhancements.privatePreview) return;
    // 宿主的“在浏览器中打开”弹窗使用 Shadow DOM，和聊天内的原生链接共用入口。
    const link = event.composedPath().find(node => node.matches?.('a[href]:not([download]):not([aria-disabled="true"])'));
    const target = previewTarget(link?.getAttribute('href'), settings.previewPorts);
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openPreview(target);
    const dialog = link.getRootNode().host?.closest('dialog[data-oc-file-dialog]');
    dialog?.dispatchEvent(new Event('cancel', { cancelable: true }));
  };
  return {
    start() { document.addEventListener('click', click, true); },
    update(next) { settings = next; },
    dispose() { document.removeEventListener('click', click, true); }
  };
}
