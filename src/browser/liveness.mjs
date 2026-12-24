// 系统级 WebSocket Ping 不经过网页脚本。手机唤醒后先确认原连接仍能双向通信。
export function watchConnection(socket, interrupt, doc = document, win = window) {
  let timer, waiting = false, stopped = false;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    waiting = false;
  }
  function idle() {
    if (stopped || doc.hidden || waiting) return;
    clearTimeout(timer);
    timer = setTimeout(probe, 25000);
  }
  function probe() {
    if (stopped || doc.hidden || waiting) return;
    cancel();
    if (socket.readyState !== 1) return interrupt();
    try {
      // 独立的探测帧不进入会话序列，不占用补发队列。
      socket.send('{"op":"probe"}');
    } catch {
      interrupt();
      return;
    }
    waiting = true;
    timer = setTimeout(() => {
      if (stopped || !waiting || doc.hidden) return;
      interrupt();
    }, 8000);
  }
  function visibility() {
    if (doc.hidden) cancel();
    else probe();
  }
  function restore(event) {
    if (event.persisted) probe();
  }
  doc.addEventListener('visibilitychange', visibility);
  win.addEventListener('online', probe);
  win.addEventListener('pageshow', restore);
  idle();
  return {
    receive(packet) {
      if (packet.op === 'alive') cancel();
      idle();
    },
    dispose() {
      stopped = true;
      cancel();
      doc.removeEventListener('visibilitychange', visibility);
      win.removeEventListener('online', probe);
      win.removeEventListener('pageshow', restore);
    }
  };
}
