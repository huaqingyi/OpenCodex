// 只用显示给本页的内容计算版本。ID 区分连续相同的回复，版本识别同一条的回写。
// 缓存令牌不授予读取权限，调用前仍须用当前账号核对会话。
const maxPages = 24;
const lifetime = 5 * 60 * 1000;
const maxText = 192000;

export function historyTail(now = Date.now, token = () => crypto.randomUUID()) {
  const pages = new Map();
  // 只缓存当前首批可见记录。页数、总字数和有效期都有限制，正文不落盘。
  function prune() {
    const time = now();
    let size = 0;
    for (const [key, value] of pages) {
      if (value.expires <= time) pages.delete(key);
      else size += value.size;
    }
    for (const [key, value] of pages) {
      if (pages.size <= maxPages && size <= maxText) break;
      size -= value.size;
      pages.delete(key);
    }
  }
  function forget(scope, id) {
    for (const [key, entry] of pages) {
      if (entry.scope === scope && (!id || entry.id === id)) pages.delete(key);
    }
  }
  function sync(scope, key, thread, rows, next) {
    prune();
    const { id } = thread;
    const previous = pages.get(key);
    const known = previous && previous.scope === scope && previous.id === id;
    const messages = rows.map(row => row.message);
    const fallback = {thread, messages, next};
    const size = messages.reduce((total, m) => total + m.text.length, 0);
    // 缺失标识、重复标识、超大或空页都不猜测重叠位置。
    if (!scope || !rows.length || size > maxText || rows.length > 320 ||
        rows.some(row => !row.identity) || new Set(rows.map(r => r.identity)).size !== rows.length) {
      if (known) pages.delete(key);
      return fallback;
    }
    const remember = data => {
      const revision = token();
      if (known) pages.delete(key);
      pages.set(revision, { scope, id, rows, size, expires: now() + lifetime });
      prune();
      return { ...data, revision };
    };
    if (!known) return remember(fallback);
    const old = previous.rows;
    const same = (a, b) => a && b && a.identity === b.identity &&
      a.message.text === b.message.text && a.message.role === b.message.role &&
      a.message.at === b.message.at && a.message.shortened === b.message.shortened;
    // 以新旧首批最早相交的条目对齐，校验整段重叠。分页边界变动不会改变旧页游标。
    const offset = old.findIndex(o => o.identity === rows[0].identity);
    if (offset < 0 || (offset > 0 && (old.length - offset < 3 || !next))) return remember(fallback);
    let prefix = 0;
    while (same(old[prefix + offset], rows[prefix])) prefix++;
    const remove = old.length - offset - prefix;
    // 仅信任最近两条可改写的尾部，替换时至少要有一个未改的锚点。
    if (remove > 2 || !prefix || (remove && rows.length <= prefix && next !== null)) return remember(fallback);
    if (!remove && prefix === rows.length) {
      previous.expires = now() + lifetime;
      return { thread, revision: key, remove: 0, messages: [] };
    }
    return remember({thread, remove, messages: messages.slice(prefix)});
  }
  return { sync, forget, prune, clear: () => pages.clear() };
}
