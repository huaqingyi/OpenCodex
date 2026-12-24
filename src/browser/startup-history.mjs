// 在内存中按时间顺序展开随文档送达的文字。只有整页用完后才带真实游标向前读取。
export function startupHistory(panel, label, path, options, refresh, revoke) {
  const find = selector => panel.querySelector(selector);
  const more = find('[data-earlier]'), native = find('[data-open-chat]');
  let id, excerpt, cursor, active = false, busy = false, request;
  let pending = [], replacePreview = true;
  const earlier = label('加载更早的消息', 'Earlier messages');
  const open = label('进入完整会话', 'Open full chat');
  more.textContent = earlier;
  native.textContent = open;
  function messages(parent, rows) {
    for (const item of rows) {
      const role = document.createElement('small');
      role.textContent = item.role === 'user' ? label('你', 'You') : 'Codex';
      const text = document.createElement('p');
      text.textContent = item.text;
      text.dir = 'auto';
      parent.append(role, text);
      if (item.shortened) {
        const note = document.createElement('small');
        note.textContent = label('已截短，可在完整会话查看全文。', 'Shortened. Open the full chat to read the rest.');
        parent.append(note);
      }
    }
  }
  function show(rows, replace) {
    more.parentElement.dataset.expanded = '';
    const fragment = document.createDocumentFragment();
    messages(fragment, rows);
    const previousHeight = excerpt.scrollHeight;
    const top = excerpt.scrollTop;
    if (replace) {
      excerpt.replaceChildren(fragment);
      excerpt.scrollTop = Math.max(0, excerpt.scrollHeight - excerpt.clientHeight * 1.65);
    } else {
      excerpt.prepend(fragment);
      excerpt.scrollTop = top + excerpt.scrollHeight - previousHeight;
    }
    more.textContent = earlier;
    more.hidden = !pending.length && !cursor;
    performance.mark?.('oc-history-page');
  }
  more.onclick = async () => {
    if (!id || busy || location.pathname !== path || options.signal.aborted) return;
    active = true;
    if (pending.length) {
      // 第一次以完整消息替换三条摘要，以后只往前插入，避免重复并保持滚动位置。
      const count = replacePreview ? 12 : 16;
      show(pending.splice(Math.max(0, pending.length - count)), replacePreview);
      replacePreview = false;
      performance.mark?.('oc-history-local');
      refresh();
      return;
    }
    busy = true;
    more.disabled = true;
    more.textContent = label('正在读取…', 'Loading…');
    refresh();
    request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 15000);
    try {
      const response = await fetch('/oc/history/read', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        cache: 'no-store', credentials: 'same-origin', priority: 'high', signal: request.signal,
        body: JSON.stringify({ threadId: id, cursor: cursor || null })
      });
      if (options.signal.aborted || location.pathname !== path) return;
      if ([401, 403, 404].includes(response.status)) {
        // 账号、权限或归档状态发生变化时，撤下旧的可读内容。
        revoke(response.status);
        return;
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (options.signal.aborted || location.pathname !== path) return;
      if (data.thread?.id !== id || !Array.isArray(data.messages) ||
          (data.next && data.next === cursor)) throw Error();
      const replace = !cursor;
      cursor = data.next;
      show(data.messages, replace);
    } catch {
      more.textContent = label('读取失败，点此重试', 'Retry earlier messages');
    } finally {
      busy = false;
      more.disabled = false;
      clearTimeout(timeout);
      refresh();
    }
  };
  options.signal.addEventListener('abort', () => request?.abort(), { once:true });
  native.onclick = () => { active = false; refresh(); };
  return {
    clear() {
      request?.abort();
      more.hidden = native.hidden = true;
      delete more.parentElement.dataset.expanded;
      active = false;
      id = cursor = excerpt = undefined;
      pending = [];
    },
    render(target, container, data) {
      id = target;
      excerpt = container;
      const rows = data.messages;
      const latest = rows.slice(-3);
      const complete = data.completePage === true;
      cursor = complete ? data.next : null;
      replacePreview = true;
      pending = complete && (rows.length > 3 || latest.some(row => row.text.length > 800)) ? rows.slice() : [];
      messages(excerpt, latest.map(row => row.text.length > 800
        ? { ...row, text: row.text.slice(0, 800) + '…', shortened: true } : row));
      more.hidden = complete && !pending.length && !cursor;
      // 仅实际离开末尾时保留阅读位置。双指缩放、边界回弹、点击和轻微抖动都不阻止进入聊天。
      container.addEventListener('scroll', () => {
        if (active || excerpt !== container) return;
        const end = container.scrollHeight - container.clientHeight;
        if (end <= 8 || end - container.scrollTop <= 8) return;
        active = true;
        refresh();
      }, { ...options, passive: true });
    },
    hold(ready, writing) {
      native.hidden = !ready || !active || writing;
      return active && location.pathname === path;
    }
  };
}
