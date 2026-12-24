import { phoneGestures } from '../../src/browser/phone-gestures.mjs';
import { readingWindow } from './reading-window.js';
import { waitForChat } from './wait-for-chat.js';
phoneGestures();
// 不依赖桌面运行时。搜索词和游标只在内存及 POST 请求中使用。
const byId = id => document.getElementById(id);
const lang = document.documentElement.lang;
const label = (zh, en) => lang.startsWith('zh') ? zh : en;
const id = new URLSearchParams(location.hash.slice(1)).get('thread');
const isId = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const list = byId('threads'), messages = byId('messages'), statusBox = byId('status');
const term = byId('term'), more = byId('more'), retry = byId('retry'), chat = byId('chat');
const refresh = byId('refresh'), logout = byId('logout');
const historyTitle = label('会话历史', 'Chat history');
const readOnly = label('只读', 'Read only');
const unavailable = label('暂时读不到会话，请稍后重试。', 'Could not load history. Try again shortly.');
const dates = new Intl.DateTimeFormat(lang, { dateStyle: 'short', timeStyle: 'short' });
let cursor = null, search = '', active, signingOut = false;
const displayed = new Set();
const timeline = readingWindow(messages, messageRow);
const newer = byId('newer');
const activity = byId('activity'), handoff = byId('handoff'), result = byId('result'), release = byId('release');
let releasing = false, waitingUntil = 0;
const resume = waitForChat({
  id, button:byId('wait-chat'), label, post,
  expired() { clearContent(); location.reload(); },
  open(url) { if (!signingOut) location.replace(url); }
});
const released = label('已释放，可以在其他窗口继续。', 'Released. Continue in another window.');
let revision, timer, running = false, locked = false, retryOlder = false, delay = 4000;
function updateText(node, text) { if (node.textContent !== text) node.textContent = text; }
function activityLabel(thread) {
  if (thread.otherWriter) return label('其他窗口占用', 'Open elsewhere');
  if (thread.state === 'active') return label('进行中', 'Running');
  return '';
}

function element(tag, text, className) {
  // 对话和项目名称按纯文本呈现，避免自动访问消息里提到的资源。
  const node = document.createElement(tag);
  node.textContent = text || '';
  if (className) node.className = className;
  return node;
}
function dateText(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000 ? dates.format(value) : '';
}
function threadRow(thread) {
  if (!isId(thread.id) || displayed.has(thread.id)) return;
  displayed.add(thread.id);
  const link = element('a');
  link.href = '/oc/history#thread=' + thread.id;
  const meta = element('div', '', 'meta');
  meta.append(element('span', [activityLabel(thread),thread.project].filter(Boolean).join(' · ')), element('time', dateText(thread.updated)));
  link.append(element('strong', thread.title || label('未命名会话', 'Untitled chat')), meta);
  list.append(link);
}
function messageRow(message) {
  const user = message.role === 'user';
  const article = element('article', '', user ? 'user' : 'assistant');
  const meta = element('div', '', 'meta');
  meta.append(element('b', user ? label('你', 'You') : 'Codex'), element('time', dateText(message.at)));
  const body = element('p', message.text);
  body.dir = 'auto';
  article.append(meta, body);
  if (message.shortened) article.append(element('small', label('这条消息较长，请在完整会话中查看余下内容。', 'Open the full chat for the rest of this message.')));
  return article;
}
function clearContent() {
  list.replaceChildren();
  clearTimeout(timer);
  revision = undefined;
  waitingUntil = 0;
  running = locked = false;
  resume.reset();
  timeline.clear();
  newer.hidden = true;
  activity.hidden = result.hidden = handoff.hidden = true;
  result.textContent = '';
  activity.textContent = '';
  displayed.clear();
  byId('title').textContent = id ? label('只读会话', 'Read-only chat') : historyTitle;
  byId('note').textContent = id ? '' : label('查看当前账号的本机对话，原窗口可继续工作。', 'Read local chats for this account while the desktop stays connected.');
  chat.href = '/';
  chat.hidden = Boolean(id);
  byId('latest').hidden = true;
  cursor = null;
}
function updateHandoff(thread) {
  if (waitingUntil) {
    if (!thread.idleHere || Date.now() >= waitingUntil) {
      // 仅明确确认独立窗口卸载后才显示成功。若期间其他窗口接手，沿用只读提示。
      waitingUntil = 0;
      result.textContent = thread.state === 'notLoaded' && !thread.otherWriter ? released :
        thread.otherWriter ? label('会话已由其他窗口接手。', 'The chat is now open in another window.') :
        label('独立窗口仍在使用此会话。', 'The separate window still has this chat open.');
    }
  }
  handoff.hidden = !!waitingUntil || thread.otherWriter || thread.state === 'active' || !thread.idleHere || thread.state !== 'idle';
}
function render(data, older, later = false) {
  if (id) {
    if (data.thread?.id !== id || !Array.isArray(data.messages)) throw Error();
    updateText(byId('title'), data.thread.title || historyTitle);
    updateText(byId('note'), [readOnly, data.thread.project, dateText(data.thread.updated)].filter(Boolean).join(' · '));
    running = data.thread.state === 'active';
    locked = !!data.thread.otherWriter;
    chat.href = '/c/' + id;
    chat.hidden = locked;
    resume.update(data.thread);
    updateHandoff(data.thread);
    activity.hidden = !running && !locked;
    updateText(activity, locked
      ? label('其他窗口正在使用此会话。可继续阅读，或点「解锁后进入」等待原窗口关闭会话，最多等 10 分钟。', 'Open in another window. Keep reading or choose “Open when free” to wait up to 10 minutes.')
      : running ? label('任务进行中，自动更新。', 'Task in progress. Updates automatically.') : '');
    if (older || later) {
      timeline.add(data.messages, older, older ? cursor : timeline.newer, data.next);
      if (timeline.hasNewer) revision = undefined;
      else if (later) revision = isId(data.revision) ? data.revision : undefined;
    } else {
      if (data.remove !== undefined) {
        if (!revision || !isId(data.revision)) throw Error();
        timeline.patch(data.remove, data.messages);
      } else {
        timeline.clear();
        timeline.add(data.messages,false,null,data.next);
      }
      revision = isId(data.revision) ? data.revision : undefined;
    }
    if (!timeline.length) statusBox.textContent = data.next
      ? label('这段记录只有工具操作，可继续往前翻。', 'Only tool activity on this page. Load earlier messages.')
      : label('暂无文字消息。', 'No text messages yet.');
    byId('latest').hidden = !timeline.length && !timeline.hasNewer;
    newer.hidden = !timeline.hasNewer;
  } else {
    if (!Array.isArray(data.threads)) throw Error();
    for (const thread of data.threads) threadRow(thread);
    if (!displayed.size) statusBox.textContent = label('没有找到会话。', 'No matching chats.');
  }
}
async function post(path, body, controller) {
  const timer = setTimeout(() => controller.abort(), 32000);
  try {
    const response = await fetch(path, {
      method: 'POST', signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!response.ok) {
      const detail = response.status === 409 ? await response.json().catch(() => ({})) : {};
      throw Object.assign(Error(), { status: response.status, reason:detail?.reason });
    }
    return await response.json();
  } finally { clearTimeout(timer); }
}
// 只在可见会话末尾做轻量检查。浏览早期消息时暂停，回到末尾后补上变动。
function follow() {
  clearTimeout(timer);
  if (!id || document.hidden || signingOut || active || timeline.hasNewer ||
      (!revision && !locked && !running && !waitingUntil)) return;
  timer = setTimeout(() => {
    if ((waitingUntil || atEnd()) && !document.hidden) void loadPage(false, true);
    else follow();
  }, waitingUntil ? 4000 : delay);
}
function atEnd() { return document.documentElement.scrollHeight - innerHeight - scrollY < 96; }
async function loadPage(older = false, auto = false, later = false) {
  if (signingOut || releasing || (older && (!cursor || active)) || (auto && active) ||
      (later && (!timeline.hasNewer || active))) return;
  clearTimeout(timer);
  active?.abort();
  const request = active = new AbortController();
  const refreshing = !older && id && (timeline.length > 0 || timeline.hasNewer);
  if (!older && !refreshing) clearContent();
  const olderAnchor = older ? messages.firstElementChild : later && messages.lastElementChild;
  const anchorTop = olderAnchor && olderAnchor.getBoundingClientRect().top;
  // 翻页期间保持按钮所占空间，避免视口在窄屏上来回跳动。
  newer.disabled = release.disabled = more.disabled = true;
  if (!refreshing) more.hidden = !older;
  retry.hidden = true;
  refresh.disabled = !auto;
  statusBox.textContent = older || refreshing ? '' : label('正在读取…', 'Loading…');
  more.textContent = older ? label('正在读取…', 'Loading…') : moreLabel;
  try {
    if (id && !isId(id)) throw Object.assign(Error(), { status: 404 });
    const version = !timeline.oversized && !timeline.hasNewer && revision;
    const query = id ? { threadId: id, ...(older ? {cursor} : later ? {cursor:timeline.newer} : version ? {revision} : {}) } : { search, cursor };
    const data = await post('/oc/history/read', query, request);
    if (request !== active) return;
    if (older && data.next && data.next === cursor) throw Error();
    // 被回收的页面只在游标仍然连续时拼回，否则重新读取最新内容。
    if (later && data.next !== timeline.boundary) { void loadPage(); return; }
    const stick = !auto || atEnd();
    // 后台校验期间用户已经上翻且锚点失效时不清屏，下次回到尾部重新请求。
    if (auto && !stick && data.remove === undefined) {
      if (waitingUntil && data.thread?.id === id) updateHandoff(data.thread);
      return;
    }
    statusBox.textContent = '';
    const changed = data.remove !== 0 || data.messages?.length;
    render(data, older, later);
    cursor = id ? timeline.previous : data.next;
    more.hidden = !cursor;
    if (olderAnchor?.isConnected) window.scrollBy(0, olderAnchor.getBoundingClientRect().top - anchorTop);
    if (id && !older && !later && timeline.length && stick && (!auto || changed)) goToLatest();
    if (!older) delay = running ? (changed ? 2000 : Math.min(7000, delay + 1000)) :
      locked ? (changed ? 3500 : Math.min(15000, delay + 3000)) : 45000;
  } catch (error) {
    if (request !== active) return;
    retryOlder = older;
    more.hidden = !cursor;
    if (error.status === 401) { clearContent(); location.reload(); return; }
    if ([403, 404].includes(error.status)) {
      clearContent();
      statusBox.textContent = error.status === 404
        ? label('当前账号中找不到这个会话。', 'Chat not found for this account.')
        : label('只读历史已关闭。', 'Read-only history is disabled.');
      return;
    }
    delay = Math.min(60000, Math.max(delay * 2, 10000));
    statusBox.textContent = unavailable;
    retry.hidden = false;
  } finally {
    if (request === active) {
      active = undefined;
      newer.disabled = release.disabled = more.disabled = refresh.disabled = false;
      more.textContent = moreLabel;
      follow();
    }
  }
}
function goToLatest() {
  if (timeline.hasNewer) void loadPage();
  else timeline.latest();
}
function submit() {
  search = term.value.trim();
  void loadPage();
}
async function signOut() {
  if (signingOut) return;
  signingOut = true;
  active?.abort();
  active = undefined;
  logout.disabled = true;
  clearContent();
  more.hidden = retry.hidden = true;
  try {
    await post('/oc/logout', {}, new AbortController());
    location.replace('/oc/history');
  } catch (error) {
    if (error.status === 401) { location.reload(); return; }
    signingOut = logout.disabled = false;
    statusBox.textContent = label('退出失败，请检查网络后再次退出。', 'Sign-out failed. Check your connection and try again.');
  }
}
// 主动交回空闲写入权，和只读刷新完全分离。发送超时不自动重试操作。
byId('release-note').textContent = label('独立窗口仍占用这个空闲会话。要在其他窗口续写，可以在这里释放。', 'The separate window still holds this idle chat. Release it to continue elsewhere.');
release.textContent = label('释放空闲会话', 'Release idle chat');
release.onclick = async () => {
  if (!isId(id) || handoff.hidden || releasing || signingOut || active || running || locked) return;
  clearTimeout(timer);
  const request = active = new AbortController();
  releasing = release.disabled = more.disabled = refresh.disabled = true;
  result.hidden = false;
  result.textContent = label('正在检查会话状态…', 'Checking chat status…');
  try {
    const data = await post('/oc/history/release-idle', {threadId:id}, request);
    if (active !== request) return;
    waitingUntil = data.released ? 0 : Date.now() + 120000;
    handoff.hidden = true;
    result.textContent = data.released
      ? released
      : label('已请求释放，仍在等待原窗口关闭会话。', 'Release requested. Waiting for the original window.');
  } catch (error) {
    if (active !== request) return;
    if (error.status === 401) { clearContent(); location.reload(); return; }
    const reasons = new Map([
      ['queued', label('尚未释放。会话中还有排队消息。', 'Messages are still queued in this chat.')],
      ['terminal', label('尚未释放。会话中还有后台终端。', 'A background terminal is still open in this chat.')],
      ['goal', label('尚未释放。会话中还有未完成的目标。', 'This chat still has an unfinished goal.')],
      ['retry', label('暂时无法核实任务状态，请稍后重试。', 'Could not verify task status. Try again shortly.')]
    ]);
    result.textContent = reasons.get(error.reason) ?? (error.status === 409
      ? label('尚未释放。请确认任务已结束，关闭完整聊天网页，并在独立窗口切换到其他会话。', 'Still in use. Wait for the task to finish, close full chat tabs and switch away in the separate window.')
      : label('暂时无法确认是否释放，请刷新查看。', 'Release could not be confirmed. Refresh to check.'));
  } finally {
    if (active === request) {
      active = undefined;
      releasing = release.disabled = more.disabled = refresh.disabled = false;
      void loadPage(false, true);
    }
  }
};
byId('latest').textContent = label('到末尾', 'Latest');
byId('latest').onclick = goToLatest;
byId('back').hidden = !id;
byId('back').textContent = label('全部会话', 'All chats');
byId('preview').textContent = label('预览', 'Previews');
if (id) byId('preview').hidden = true;
chat.textContent = id ? label('完整会话', 'Full chat') : label('进入对话', 'Chat');
document.title = historyTitle + ' · OpenCodex';
byId('controls').hidden = Boolean(id);
term.placeholder = label('搜索会话标题', 'Search chat titles');
term.setAttribute('aria-label', term.placeholder);
byId('search').textContent = label('搜索', 'Search');
const moreLabel = id ? label('加载更早的消息', 'Load earlier messages') : label('更多会话', 'More chats');
retry.textContent = label('重试', 'Retry');
refresh.textContent = id ? label('刷新到最新消息', 'Refresh latest messages') : label('刷新列表', 'Refresh list');
logout.textContent = label('退出登录', 'Sign out');
byId('search').onclick = submit;
term.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) submit(); });
term.addEventListener('input', () => { if (search && !term.value) submit(); });
newer.textContent = label('加载后续消息', 'Load newer messages');
newer.onclick = () => loadPage(false,false,true);
more.onclick = () => loadPage(true);
retry.onclick = () => loadPage(retryOlder && Boolean(cursor));
refresh.onclick = () => loadPage();
logout.onclick = signOut;
// 链接只把会话标识放入片段，不随页面请求传输。返回时重新核实登录状态。
document.addEventListener('visibilitychange', () => {
  resume.visibility();
  clearTimeout(timer);
  if (!document.hidden && id && !active && !timeline.hasNewer && (revision || locked || running || waitingUntil)) {
    if (waitingUntil || atEnd()) void loadPage(false, true);
    else follow();
  }
});
window.addEventListener('hashchange', () => { clearContent(); location.reload(); });
window.addEventListener('pagehide', () => { active?.abort(); active = undefined; clearContent(); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
void loadPage();
