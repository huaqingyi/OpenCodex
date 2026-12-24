// 只修正被宿主标题栏裁掉的预览标签。位置依据实际 inset 计算，宽屏及无裁切页面保持原状。
export function clippedOffset(clip, left, origin) {
  const parts = /^inset\(([-.\dpx\s]+)\)$/.exec(clip)?.[1].trim().split(/\s+/);
  if (!parts?.length || parts.length > 4 || !parts.every(v => /^-?\d+(?:\.\d+)?px$/.test(v))) return 0;
  return Math.max(0, Math.ceil(origin + parseFloat(parts[3] ?? parts[1] ?? parts[0]) - left));
}

export function previewTabs(root, id) {
  const style = document.createElement('style');
  const selector = '[data-app-shell-tab-strip-controller="right"]';
  const scoped = selector + '[data-oc-preview-strip]';
  let owner, offset = 0;
  function clear() {
    if (owner) delete owner.dataset.ocPreviewStrip;
    style.remove();
    owner = undefined;
    offset = 0;
  }
  function refresh() {
    if (window.innerWidth > 760) return clear();
    const strip = document.querySelector(selector);
    const clip = strip?.closest('[style*="clip-path"]');
    if (!clip || !strip.querySelector('[data-tab-id="' + CSS.escape(id) + '"]')) return clear();
    if (strip !== owner) clear();
    const left = strip.getBoundingClientRect().left - offset;
    const next = clippedOffset(getComputedStyle(clip).clipPath, left, clip.getBoundingClientRect().left);
    if (!next) return clear();
    if (next === offset) return;
    owner = strip;
    offset = next;
    strip.dataset.ocPreviewStrip = '';
    // 让原来的横向滚动条容纳窄屏标签。收回新标签按钮末端的空白，保留关闭按钮的点击区域。
    style.textContent = scoped + '{margin-left:' + offset + 'px;overflow-x:auto;scrollbar-width:none}' +
      scoped + ' [data-tab-id]:has([role="tab"]){min-width:65px}' +
      scoped + ' + :has(button) > :only-child:has(button){padding-inline-end:0}';
    if (!style.isConnected) root.append(style);
    const active = strip.querySelector('[role="tab"][aria-selected="true"]');
    if (active) {
      const a = active.getBoundingClientRect(), b = strip.getBoundingClientRect();
      if (a.left < b.left) strip.scrollLeft += a.left - b.left;
      else if (a.right > b.right) strip.scrollLeft += a.right - b.right;
    }
  }
  refresh();
  return { refresh, dispose:clear };
}
