import { historyTail } from './tail.mjs';
import { isUsageId } from '../shared/threads.mjs';

const display = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const pageSize = 80;
export const currentThreads = Object.freeze({
  currentAccountOnly: true, archived: false, sortKey: 'updated_at', sortDirection: 'desc'
});

// 桌面端的附加上下文和问答表单在不同版本中有多种包装，只提取可读的正文。
function userText(content) {
  let text = content.filter(p => p?.type === 'text' && typeof p.text === 'string')
    .map(p => p.text).join('\n').trim();
  if (/^<(?:environment_context|permissions instructions|developer_instructions|subagent_notification)[ >]/.test(text)) return;
  if (/^(?:#{1,2} (?:Browser comments|Files mentioned by the user|Applications mentioned by the user):|<appshot )/m.test(text)) {
    // 页面证据中也可能有标题，使用附加上下文后的最后一个请求标题。
    const start = text.lastIndexOf('\n## My request:');
    if (start >= 0) text = text.slice(start + '\n## My request:'.length).trim();
  }
  if (text.startsWith('<send_user_message_question_reply>')) {
    try {
      const fields = JSON.parse(text.replace(/^<send_user_message_question_reply>\s*/, '')
        .replace(/<\/send_user_message_question_reply>\s*$/, ''));
      if (!Array.isArray(fields)) return;
      return fields.map(field => {
        const answer = Array.isArray(field?.answer) ? field.answer.filter(x => typeof x === 'string').join(', ') : field?.answer;
        if (typeof answer !== 'string') return '';
        return [typeof field.question === 'string' && field.question, answer].filter(Boolean).join('\n');
      }).filter(Boolean).join('\n\n').trim();
    } catch { return; }
  }
  return text;
}

// 只有对话双方的可见文本进入网页，命令、工具返回、推理内容和附件数据都留在本机。
export function visibleMessage(entry) {
  const item = entry?.item;
  let text;
  if (item?.type === 'userMessage' && Array.isArray(item.content)) {
    text = userText(item.content);
  } else if (item?.type === 'agentMessage' && !item.moderation?.moderated && typeof item.text === 'string') {
    text = item.text.trim();
    // 浏览器活动结束标志是界面指令，无需重复插入对话。
    if (/^::browser-complete\{title="[^"\n]*"\}$/.test(text)) return;
  }
  if (!text) return;
  const at = entry.startedAtMs ?? item.startedAtMs ?? entry.completedAtMs;
  return {
    role: item.type === 'agentMessage' ? 'assistant' : 'user',
    text: text.slice(0, 48000),
    shortened: text.length > 48000,
    at: Number.isSafeInteger(at) ? at : null
  };
}

function summary(thread) {
  const project = display(thread.cwd, 4096).split(/[\\/]/).filter(Boolean).pop();
  return {
    id: thread.id,
    title: display(thread.name, 180) || display(thread.preview, 90),
    project: display(project, 90),
    updated: Number.isSafeInteger(thread.updatedAt) ? thread.updatedAt * 1000 : null,
    // 仅暴露公开运行状态，不把宿主路径、用户或进程信息传到浏览器。
    ...(['active','idle','notLoaded','systemError'].includes(thread.status?.type)
      ? { state: thread.status.type } : {})
  };
}

// 截短的摘要不带下一页游标，展开时须从第一页重读，不能跳过未展示的文字。
function excerpt(messages) {
  return messages.slice(0, 3).reverse().map(message => message.text.length > 800
    ? { ...message, text: message.text.slice(0, 800) + '…', shortened: true } : message);
}

// 只把连续的整页文字附在启动文档中。超出预算的页仍由后续的正常分页读取。
async function startupPage(thread, items) {
  const messages = [];
  const encoder = new TextEncoder();
  const deadline = Date.now() + 150;
  let next = null;
  for (let i = 0; i < 6; i++) {
    const remaining = deadline - Date.now();
    if (i && remaining <= 0) break;
    let page;
    try {
      page = await items(next, remaining);
    } catch (error) {
      if (!messages.length) throw error;
      break;
    }
    const rows = page.data.map(visibleMessage).filter(Boolean);
    const candidate = messages.concat(rows);
    const cursor = page.nextCursor || null;
    if (next && next === cursor) break;
    if (candidate.length > 80 || candidate.reduce((n, row) => n + row.text.length, 0) > 32768 ||
        encoder.encode(JSON.stringify({ thread, messages: candidate, next: cursor, completePage: true })).length > 32768) {
      if (!messages.length) return { thread, messages: excerpt(rows), next: null };
      break;
    }
    messages.push(...rows);
    next = cursor;
    if (!next || messages.length >= 25) break;
  }
  return { thread, messages: messages.reverse(), next, completePage: true };
}

// 仅读取当前账号下的本机会话。方法名、主机和页大小全部固定，不接受网页传入的 RPC 指令。
export function createReader(forHost, tail = historyTail()) {
  return async ({ threadId, threadIds, cursor, search, quick = false, startup = false, scope, revision } = {}) => {
    if (!forHost) return { unavailable: true };
    if (threadId != null && !isUsageId(threadId)) return { missing: true };
    if (cursor != null && (typeof cursor !== 'string' || cursor.length > 4096)) return { unavailable: true };
    const local = forHost('local');
    const request = (method, params, timeoutMs = 7500) => local.sendRequest(method, params, { timeoutMs });
    const filters = currentThreads;
    // 侧栏和直链只查指定行的索引，不向浏览器转发标题、正文或其他会话。
    if (threadIds != null) {
      if (!Array.isArray(threadIds) || !threadIds.length || threadIds.length > 100 ||
          threadIds.some(id => typeof id !== 'string' || !isUsageId(id))) return { unavailable:true };
      const ids = new Set(threadIds);
      const result = await request('thread/list', { ...filters, includedThreadIds: [...ids], limit: ids.size }, 2000);
      return {threads:result.data.filter(t => ids.has(t.id) && !t.ephemeral)
        .map(t => ({id:t.id, state:summary(t).state}))};
    }
    if (!threadId) {
      const result = await request('thread/list', { ...filters, limit: quick ? 5 : 25,
        searchTerm: display(search, 120) || null, cursor: cursor || null });
      return {
        threads: result.data.filter(t => isUsageId(t.id) && !t.ephemeral).map(summary),
        next: result.nextCursor || null
      };
    }
    // 每页都复核归属。切换账号、归档和删除后，旧链接不再展示内容。
    const match = await request('thread/list', { ...filters, includedThreadIds: [threadId], limit: 1 });
    const thread = match.data.find(t => t.id === threadId && !t.ephemeral);
    if (!thread) {
      tail.forget(scope, threadId);
      return { missing: true };
    }
    const items = (position, timeoutMs) => request('thread/items/list', {
      threadId, cursor: position, sortDirection: 'desc', limit: pageSize, deferImages: true,
      deferOutput: { commandExecution: true, mcpToolCall: true }
    }, timeoutMs);
    // 启动文档走内部查询，公开 quick 请求仍只返回少量摘要。
    if (startup && quick && !cursor) return startupPage(summary(thread), items);
    const messages = [], rows = [];
    const started = Date.now();
    let length = 0;
    let next = cursor || null;
    // 长工具调用可能跨页。以原始游标推进，避免重复显示或漏掉中间的用户消息。
    for (let i = 0; i < 4; i++) {
      const result = await items(next);
      for (const entry of result.data) {
        const message = visibleMessage(entry);
        if (message) {
          length += message.text.length;
          messages.push(message);
          if (scope && !cursor && !quick) {
            const { turnId, item } = entry;
            const valid = id => typeof id === 'string' && id.length > 0 && id.length <= 160;
            rows.push({ message, identity: valid(turnId) && valid(item.id) && JSON.stringify([turnId,item.id]) });
          }
          if (quick && messages.length >= 3) break;
        }
      }
      if (quick && (messages.length || i >= 1)) { next = null; break; }
      if (next && next === result.nextCursor) throw Error('Unchanged history cursor');
      next = result.nextCursor || null;
      // 首屏优先快速返回，向前翻页时多取几段，降低长对话在手机上的操作次数。
      if (!next || messages.length >= (cursor ? 36 : 10) || length >= 96000 || Date.now() - started > 6000) break;
    }
    if (scope && !cursor && !quick) return tail.sync(scope, revision, summary(thread), rows.reverse(), next);
    return { thread: summary(thread), messages: quick ? excerpt(messages) : messages.reverse(), next };
  };
}
