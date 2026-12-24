'use strict';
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
  meta.append(element('span', thread.project), element('time', dateText(thread.updated)));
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
  messages.replaceChildren();
  displayed.clear();
  byId('title').textContent = id ? label('只读会话', 'Read-only chat') : historyTitle;
  byId('note').textContent = id ? '' : label('查看当前账号的本机对话，原窗口可继续工作。', 'Read local chats for this account while the desktop stays connected.');
  chat.href = '/';
  chat.hidden = Boolean(id);
  byId('latest').hidden = true;
  cursor = null;
}
function render(data, older) {
  if (id) {
    if (data.thread?.id !== id || !Array.isArray(data.messages)) throw Error();
    byId('title').textContent = data.thread.title || historyTitle;
    byId('note').textContent = [readOnly, data.thread.project, dateText(data.thread.updated)].filter(Boolean).join(' · ');
    chat.href = '/c/' + id;
    chat.hidden = false;
    const fragment = document.createDocumentFragment();
    for (const item of data.messages) fragment.append(messageRow(item));
    // 保留首次可见的消息位置。禁用自动锚定的浏览器也能连续向前阅读。
    const anchor = messages.firstElementChild;
    const top = anchor?.getBoundingClientRect().top;
    messages.prepend(fragment);
    if (older && anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - top);
    if (!messages.childElementCount) statusBox.textContent = data.next
      ? label('这段记录只有工具操作，可继续往前翻。', 'Only tool activity on this page. Load earlier messages.')
      : label('暂无文字消息。', 'No text messages yet.');
    if (messages.childElementCount) byId('latest').hidden = false;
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
    if (!response.ok) throw Object.assign(Error(), { status: response.status });
    return await response.json();
  } finally { clearTimeout(timer); }
}
async function loadPage(older = false) {
  if (signingOut || (older && (!cursor || active))) return;
  active?.abort();
  const request = active = new AbortController();
  if (!older) clearContent();
  // 翻页期间保持按钮所占空间，避免视口在窄屏上来回跳动。
  more.disabled = true;
  more.hidden = !older;
  retry.hidden = true;
  statusBox.textContent = older ? '' : label('正在读取…', 'Loading…');
  more.textContent = older ? label('正在读取…', 'Loading…') : moreLabel;
  try {
    if (id && !isId(id)) throw Object.assign(Error(), { status: 404 });
    const query = id ? { threadId: id, cursor } : { search, cursor };
    const data = await post('/oc/history/read', query, request);
    if (request !== active) return;
    if (data.next && data.next === cursor) throw Error();
    statusBox.textContent = '';
    render(data, older);
    more.hidden = !data.next;
    cursor = data.next;
    if (id && !older && messages.childElementCount) goToLatest();
  } catch (error) {
    if (request !== active) return;
    more.hidden = true;
    if (error.status === 401) { clearContent(); location.reload(); return; }
    if ([403, 404].includes(error.status)) {
      clearContent();
      statusBox.textContent = error.status === 404
        ? label('当前账号中找不到这个会话。', 'Chat not found for this account.')
        : label('只读历史已关闭。', 'Read-only history is disabled.');
      return;
    }
    statusBox.textContent = unavailable;
    retry.hidden = false;
  } finally {
    if (request === active) {
      active = undefined;
      more.disabled = false;
      more.textContent = moreLabel;
    }
  }
}
function goToLatest() {
  window.scrollTo(0, document.documentElement.scrollHeight);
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
more.onclick = () => loadPage(true);
retry.onclick = () => loadPage(Boolean(cursor));
refresh.onclick = () => loadPage();
logout.onclick = signOut;
// 链接只把会话标识放入片段，不随页面请求传输。返回时重新核实登录状态。
window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pagehide', () => { active?.abort(); active = undefined; clearContent(); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
void loadPage();
