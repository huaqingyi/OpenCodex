import { startupHistory } from './startup-history.mjs';
import { inView, startupLayout } from './startup-layout.mjs';
import { startupDraft } from './startup-draft.mjs';
import { homeModules } from './startup-home.mjs';

// 此脚本在桌面运行时之前执行。首屏只访问同源、受认证的历史接口。
const panel = document.querySelector('[data-oc-boot]');
if (panel) globalThis.__ocStartup = begin(panel);

function begin(panel) {
  const find = selector => panel.querySelector(selector);
  const label = (zh, en) => panel.lang.startsWith('zh') ? zh : en;
  const title = find('[role=status]'), detail = find('[data-detail]'), seconds = find('time');
  const history = find('[data-history]'), preview = find('[data-preview]'), dismiss = find('[data-dismiss]');
  const path = location.pathname;
  const id = new URL(history.href).hash.slice('#thread='.length);
  const reading = path.startsWith('/c/');
  let invalid = false;
  const routed = new URLSearchParams(location.search).has('oc_path');
  let connected = false, bridge = false, loaded = false, error, stopped = false, compactAt, rendered = false;
  const cancel = new AbortController(), options = { signal: cancel.signal };
  const reveal = startupLayout(path, options);
  const draft = startupDraft(panel, label, path, options, () => progress(), () => dispose());
  const pages = startupHistory(panel, label, path, options, () => progress(), revoke);
  const home = homeModules(panel, label, path, preview, options, progress);
  function revoke(status) {
    if (stopped || invalid) return;
    invalid = true;
    preview.replaceChildren();
    preview.hidden = true;
    history.hidden = true;
    pages.clear();
    draft.revoke();
    rendered = false;
    error = status === 401 ? label('登录已过期，请重新登录', 'Session expired. Sign in again')
      : label('此会话的预览已不可用', 'Preview no longer available');
    progress();
  }
  let finish, interactive = false;
  const ready = new Promise(resolve => { finish = resolve; });
  const mark = name => performance.mark?.('oc-' + name);
  function dispose() {
    if (stopped) return;
    stopped = true;
    clearInterval(tick);
    clearTimeout(previewTimeout);
    request.abort();
    cancel.abort();
    // 完整界面接手后立即释放预读的私人文字。
    pages.clear();
    preview.replaceChildren();
    panel.remove();
    finish();
    if (!interactive) mark('dismissed');
  }
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function progress() {
    if (stopped) return;
    const elapsed = Math.floor(performance.now() / 1000);
    // 宿主可能在实际会话渲染前移除原生占位；检测到操作区后让出整个编辑区。
    if (!routed) reveal();
    const visible = selector => [...document.querySelectorAll(selector)].find(node => inView(node) &&
      !node.closest('[data-app-shell-tab-panel-controller="right"],[data-rail-chat-transcript]'));
    const composer = visible('[data-codex-composer-root] [contenteditable=true]');
    const native = reading && visible('[data-turn-transcript],[data-history-message-id],[data-user-message-bubble]');
    const other = visible('#root [role="alert"],#root [role="dialog"],[data-oc-connection]');
    const same = location.pathname === path;
    const readyNow = same && composer && (!reading || native);
    // 只读或已占用会话可能没有编辑器，仍须让用户看到原生提示。
    const viewable = same && native && !composer;
    if (readyNow && !interactive) {
      interactive = true;
      home.remember();
      finish();
      mark('interactive');
    }
    const writing = draft.update(readyNow ? composer : null);
    const browsing = pages.hold(readyNow || viewable, writing);
    if (!writing && !browsing && (!same || readyNow || viewable ||
        (routed && visible('#root button:enabled')))) return dispose();
    if (!writing && !browsing && (composer || other)) {
      if (!compactAt) {
        compactAt = performance.now();
        panel.dataset.compact = '';
        mark('controls');
      }
      // 仅有按钮或侧栏不代表正文已到达，保留可收起的同步提示。
    }
    const offline = navigator.onLine === false;
    const failed = offline || error;
    const slow = elapsed >= 12;
    panel.toggleAttribute('data-failed', Boolean(failed));
    panel.toggleAttribute('data-slow', slow);
    dismiss.hidden = home.waiting() || writing || browsing && readyNow || !(compactAt || slow || failed);
    text(dismiss, label('收起', 'Dismiss'));
    const stage = home.waiting() ? label('选择会话', 'Choose a chat') :
      !bridge ? label('正在加载连接组件', 'Loading the connection') :
      !connected ? label('正在连接电脑', 'Connecting to your computer') :
      !loaded ? label('正在加载完整界面', 'Loading the full app') :
      reading ? label('正在同步会话', 'Syncing this chat') : label('正在同步工作区', 'Syncing your workspace');
    text(title, offline ? label('网络已断开', 'You’re offline') : viewable ? label('可查看会话', 'Chat available to view') : readyNow ? label('会话已就绪', 'Chat ready') : error || stage);
    text(seconds, elapsed + label(' 秒', ' s'));
    detail.hidden = writing || Boolean(readyNow || viewable);
    panel.toggleAttribute('data-ready', Boolean(readyNow || viewable));
    text(detail, offline ? label('网络恢复后可重新加载。', 'Reload once you’re online.') :
      error ? label('请重新加载，或稍后再试。', 'Reload or try again later.') :
      home.waiting() ? label('点选下方会话，或稍等片刻自动打开完整界面。', 'Pick a chat below or wait for the full app to open.') :
      slow ? label('等待时间较长。可以继续等待，也可以重新加载。', 'This is taking longer than usual. You can wait or reload.') :
      browsing ? label('可以继续翻阅，稍后手动进入完整会话。', 'Keep reading and open the full chat when ready.') :
      rendered ? label('已显示只读预览，完整界面就绪后自动切换。', 'Read-only preview. The full app will open automatically.') :
      label('首次加载可能需要一些时间。', 'The first visit may take a little longer.'));
  }
  const request = new AbortController();
  let previewTimeout;
  const tick = setInterval(progress, 250);
  dismiss.onclick = () => { if (!draft.active()) dispose(); };
  find('[data-retry]').onclick = event => { event.preventDefault(); location.reload(); };
  for (const event of ['offline', 'online']) addEventListener(event, progress, options);
  addEventListener('pagehide', dispose, options);
  addEventListener('error', e => {
    // 只把必要的脚本加载失败作为启动错误，忽略图片和非致命的布局告警。
    if (e.target?.tagName === 'SCRIPT' && e.target.src) {
      error = label('界面脚本加载失败', 'Could not load the app scripts');
      progress();
    } else if (e.error && /\/oc\/(?:bootstrap|browser\.)/.test(e.filename || '')) {
      error = label('连接组件启动失败', 'Connection failed to start');
      progress();
    }
  }, { ...options, capture: true });
  addEventListener('unhandledrejection', e => {
    if (/ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed/i.test(
      (e.reason?.name || '') + ' ' + (e.reason?.message || ''))) {
      error = label('界面资源加载失败', 'Could not load app resources');
      progress();
    }
  }, options);
  function put(parent, tag, value) {
    const node = document.createElement(tag);
    node.textContent = value;
    parent.append(node);
    return node;
  }
  async function read() {
    if (history.hidden || (reading && !id) || routed) return;
    previewTimeout = setTimeout(() => request.abort(), 8000);
    try {
      // 文档已带回登录后的少量预览，优先同步渲染。只有桌面查询超时才另行请求。
      const initial = preview.dataset.initial;
      delete preview.dataset.initial;
      let data;
      if (initial) {
        data = JSON.parse(initial);
      } else {
        const response = await fetch('/oc/history/read', {
          method: 'POST', cache: 'no-store', credentials: 'same-origin', priority: 'high',
          headers: { 'Content-Type': 'application/json' }, signal: request.signal,
          body: JSON.stringify(id ? { threadId: id, quick: true } : { quick: true })
        });
        if ([401, 403, 404].includes(response.status)) return revoke(response.status);
        if (!response.ok) return;
        data = await response.json();
      }
      if (stopped || invalid || path !== location.pathname || compactAt) return;
      if (id) {
        if (data.thread?.id !== id || !data.messages?.length) return;
        put(preview, 'b', data.thread.title || label('最近消息', 'Latest messages'));
        const excerpt = document.createElement('div');
        excerpt.dataset.ocExcerpt = '';
        pages.render(id, excerpt, data);
        preview.append(excerpt);
      } else {
        if (!data.threads?.length) return;
        put(preview, 'small', label('最近会话', 'Recent chats'));
        for (const row of data.threads.slice(0, 5)) {
          if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(row.id)) {
            const link = put(preview, 'a', row.title || label('未命名会话', 'Untitled chat'));
            // 远程浏览先走只读时间线。明确进入完整界面才启动原生会话和写入订阅。
            link.href = '/oc/history#thread=' + row.id;
            if (row.otherWriter) link.prepend(label('只读 · ', 'Read only · '));
            else if (row.state === 'active') link.prepend(label('进行中 · ', 'Running · '));
          }
        }
      }
      preview.dataset.ocQuick = '';
      preview.hidden = false;
      const excerpt = find('[data-oc-excerpt]');
      if (excerpt) excerpt.scrollTop = excerpt.scrollHeight;
      rendered = true;
      if (id || path === '/' || path === '/index.html') draft.enable();
      mark('preview');
    } catch {
      // 只读预览失败时，完整界面继续正常连接。
    } finally {
      clearTimeout(previewTimeout);
      progress();
    }
  }
  progress();
  const readingPreview = read();
  const modules = home.start();
  let preloaded;
  const bridgeReady = new Promise(resolve => { preloaded = resolve; });
  // 预览超时时给独立的历史请求留一个往返，桥接启动后再下载大文件。
  const url = document.querySelector('meta[name="codex-primary-runtime-preload"]')?.content;
  if (/^\/oc\/modules\/[a-f0-9]{16}\/assets\/async\/\d+\.[a-f0-9]{10}\.js$/.test(url)) {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = url;
    link.onload = () => { loaded = true; home.remember(); progress(); };
    link.fetchPriority = 'low';
    void Promise.all([modules, Promise.race([Promise.all([readingPreview, bridgeReady]), new Promise(resolve => setTimeout(resolve, 650))])])
      .then(() => {
        if (!stopped) document.head.append(link);
      });
  } else loaded = true;
  return {
    ready, dispose, preloaded,
    disableHistory() { if (!history.hidden) revoke(403); },
    bridge() { bridge = true; progress(); },
    connected() { connected = true; progress(); }
  };
}
