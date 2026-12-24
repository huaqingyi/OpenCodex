// 只读长会话按页回收屏外节点，保留实际测量的高度。只在进入邻近区域时还原。
export function readingWindow(container, row) {
  const pages = [];
  let count = 0, chars = 0, frame;
  // 以整次请求为单位回收，保留真实游标。始终至少留下一次完整的读取结果。
  const groups = [], forward = [];
  const charCount = items => items.reduce((sum,item) => sum + item.text.length,0);
  function trim(older) {
    while (groups.length > 1 && (count > 480 || chars > 768000 || groups.length > 40)) {
      const group = older ? groups.pop() : groups.shift();
      if (older) {
        forward.push(group.cursor);
        if (forward.length > 256) forward.shift();
      }
      while (pages.length && (older ? pages.at(-1) : pages[0]).group === group) {
        const page = older ? pages.pop() : pages.shift();
        observer?.unobserve?.(page.node);
        byNode.delete(page.node);
        page.node.remove();
        count -= page.items.length;
        chars -= charCount(page.items);
      }
    }
  }
  const observer = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
    for (const entry of entries) {
      const page = byNode.get(entry.target);
      if (page) page.near = entry.isIntersecting;
    }
    if (!frame) frame = requestAnimationFrame(paint);
  }, {rootMargin:'1600px 0px'});
  const byNode = new WeakMap();
  function mount(page) {
    if (page.node.childElementCount) return;
    page.node.style.height = '';
    const fragment = document.createDocumentFragment();
    for (const message of page.items) fragment.append(row(message));
    page.node.append(fragment);
  }
  function paint() {
    frame = undefined;
    // 读者向上查看时，内容高度变化不应把当前消息挤出视野。
    if (count <= 80) return;
    const visible = pages.filter(p => p.near);
    const anchor = visible.find(p => p.node.getBoundingClientRect().bottom > 0);
    const before = anchor?.node.getBoundingClientRect().top;
    const drop = [];
    for (const page of pages) {
      if (page.near || !page.node.childElementCount || page === pages.at(-1)) continue;
      drop.push([page, page.node.getBoundingClientRect().height]);
    }
    for (const [page, height] of drop) {
      page.node.style.height = height + 'px';
      page.node.replaceChildren();
    }
    for (const page of visible) mount(page);
    if (anchor) {
      const delta = anchor.node.getBoundingClientRect().top - before;
      if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
    }
  }
  function add(rows, older = false, cursor = null, next = null, append = false) {
    const chunk = [], fragment = document.createDocumentFragment();
    const group = append ? groups.at(-1) : {cursor,next};
    if (older) groups.unshift(group);
    else if (!append) {
      if (forward.length) forward.pop();
      groups.push(group);
    }
    for (let start = 0; start < rows.length; start += 16) {
      const node = document.createElement('div');
      const page = {items:rows.slice(start, start + 16), node, near:true, group};
      mount(page);
      fragment.append(node);
      byNode.set(node, page);
      observer?.observe?.(node);
      chunk.push(page);
    }
    if (older) { pages.unshift(...chunk); container.prepend(fragment); }
    else { pages.push(...chunk); container.append(fragment); }
    count += rows.length;
    chars += charCount(rows);
    trim(older);
    // 跨过阈值时，之前已经离屏的页可能不会再次触发交叉观察。
    if (observer && count > 80 && !frame) frame = requestAnimationFrame(paint);
  }
  function clear() {
    if (frame) cancelAnimationFrame(frame);
    frame = undefined;
    observer?.disconnect?.();
    pages.length = groups.length = forward.length = count = chars = 0;
    container.replaceChildren();
  }
  return {
    add, clear,
    get length() { return count; },
    get previous() { return groups[0]?.next; },
    get hasNewer() { return forward.length > 0; },
    get newer() { return forward.at(-1); },
    get boundary() { return groups.at(-1)?.cursor; },
    // 最新页本身持续追加过久时，回源重新取连续的一页和游标。
    get oversized() { return count > 480 || chars > 768000; },
    // 已校验版本的变化只允许替换最后两条和追加，旧消息节点保持身份和滚动位置。
    patch(remove, rows) {
      if (!Number.isInteger(remove) || remove < 0 || remove > Math.min(2,count)) throw Error();
      while (remove-- > 0) {
        const tail = pages.at(-1);
        mount(tail);
        chars -= tail.items.pop().text.length;
        tail.node.lastElementChild.remove();
        count--;
        if (tail.items.length) continue;
        pages.pop();
        observer?.unobserve?.(tail.node);
        tail.node.remove();
      }
      const tail = pages.at(-1);
      if (tail) mount(tail);
      let n = 0;
      while (tail && tail.items.length < 16 && n < rows.length) {
        const message = rows[n++];
        tail.items.push(message);
        chars += message.text.length;
        tail.node.append(row(message));
        count++;
      }
      if (n < rows.length) add(rows.slice(n),false,null,null,true);
      else trim(false);
    },
    latest() {
      const page = pages.at(-1);
      if (page) mount(page);
      window.scrollTo(0, document.documentElement.scrollHeight);
    }
  };
}
