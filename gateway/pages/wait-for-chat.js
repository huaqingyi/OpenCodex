// 仅在用户主动选择后等待。只读索引与正文翻页互不阻塞，取消后迟到的请求不能触发导航。
export function waitForChat({id, button, label, post, expired, open, visible = () => !document.hidden}) {
  let until = 0, timer, pending, occupied = false;
  function show() {
    button.hidden = !occupied;
    button.textContent = until ? label('取消等待', 'Cancel wait') : label('解锁后进入', 'Open when free');
    button.setAttribute('aria-pressed', String(Boolean(until)));
  }
  function pause() {
    clearTimeout(timer);
    pending?.abort();
    pending = undefined;
  }
  function reset(locked = false) {
    pause();
    occupied = locked;
    until = 0;
    show();
  }
  async function check() {
    if (!until || !visible() || pending) return;
    if (Date.now() >= until) return reset(occupied);
    const request = pending = new AbortController();
    let delay = 4000;
    try {
      const data = await post('/oc/history/read', {threadIds:[id]}, request);
      if (pending !== request || !visible()) return;
      const thread = data.threads?.find(item => item?.id === id);
      if (!thread) {
        reset();
        expired();
        return;
      }
      // 只按明确状态进入同一会话，直链由网关再次核对写锁。永远不发送消息。
      if (Date.now() < until && !thread.otherWriter && ['notLoaded','idle','active'].includes(thread.state)) {
        reset();
        open('/c/' + id);
      }
    } catch (error) {
      if (pending !== request) return;
      if ([401,403,404].includes(error.status)) {
        reset();
        expired();
      }
      delay = 10000;
    } finally {
      if (pending === request) {
        pending = undefined;
        if (visible() && until) timer = setTimeout(check, delay);
      }
    }
  }
  button.onclick = () => {
    if (until) return reset(occupied);
    if (!occupied) return;
    until = Date.now() + 10 * 60 * 1000;
    show();
    void check();
  };
  return {
    reset,
    update(thread) {
      occupied = !!thread.otherWriter;
      // 正文返回时状态也许已经变化，等待期间由独立的最新索引作最终判断。
      if (!until) show();
    },
    visibility() {
      pause();
      if (visible()) void check();
    }
  };
}
