// 视口是 CSS 像素。大屏等比缩小以限制单帧内存，手机按面板实际宽度排版。
export function dimensions(element) {
  const { width, height } = element.getBoundingClientRect();
  if (width < 48 || height < 48) return null;
  const ratio = Math.min(1, 1920 / Math.max(width, height), Math.sqrt(2073600 / (width * height)));
  return { width: Math.max(48, Math.floor(width * ratio)), height: Math.max(48, Math.floor(height * ratio)) };
}

async function paint(canvas, data, current) {
  const blob = new Blob([data], { type: 'image/jpeg' });
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!current()) return;
    if (canvas.width !== image.naturalWidth) canvas.width = image.naturalWidth;
    if (canvas.height !== image.naturalHeight) canvas.height = image.naturalHeight;
    canvas.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 错误仅映射固定状态。只有同一视图可以恢复，不提交新网址或重放输入。
export function recovery(reason, attempt) {
  const label = new Map([
    ['occupied','busy'], ['capacity','capacity'], ['mode','connecting'], ['missing','missing'],
    ['transfer','transfer'], ['loading','loading'], ['identity','identity'], ['target','identity'],
    ['target timeout','identity'], ['capture timeout','capture'], ['capture unavailable','capture'],
    ['first frame','capture'], ['page changed','loading'], ['page unavailable','loading']
  ]).get(reason);
  const stop = attempt >= 4 || (reason === 'missing' && attempt >= 2);
  return { status: label || (stop ? 'disconnected' : 'waiting'),
    delay: stop ? null : Math.min(3200, (reason === 'occupied' ? 850 : 250) * 2 ** (attempt - 1)) };
}

export function previewChannel({ canvas, route, getClientId, status, snapshot, focus, mode }) {
  let ws, retry, pulse, resize, attempt = 0, disposed = false, rendered = false;
  let lastResponse, watching = false, size, deadline, stopped = false;
  const usable = () => !disposed && !document.hidden && canvas.isConnected;
  function send(packet) {
    if (ws?.readyState !== 1 || !usable()) return;
    if (ws.bufferedAmount > 128 * 1024) {
      ws.close();
      return;
    }
    ws.send(JSON.stringify(packet));
  }
  function disconnect() {
    clearInterval(pulse);
    clearTimeout(retry);
    clearTimeout(resize);
    clearTimeout(deadline);
    retry = resize = pulse = undefined;
    const previous = ws;
    ws = undefined;
    rendered = false;
    if (previous) {
      // 关闭后立即断开回调对画布的引用，延迟到达的解码结果由 current 再校验。
      previous.onmessage = previous.onopen = previous.onclose = null;
      previous.close(1000);
    }
  }
  function connect() {
    disconnect();
    if (!usable() || !(size = dimensions(canvas))) return;
    let reason;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = ws = new WebSocket(protocol + '//' + location.host +
      '/oc/browser?client=' + encodeURIComponent(getClientId()));
    current.binaryType = 'arraybuffer';
    lastResponse = performance.now();
    deadline = setTimeout(() => {
      if (ws === current && !rendered) {
        reason = 'first frame';
        current.close();
      }
    }, 9500);
    current.onopen = () => {
      if (ws === current) send({ ...route, ...size });
    };
    pulse = setInterval(() => {
      if (ws !== current) return;
      if (performance.now() - lastResponse > 15000) current.close();
      else send({ op: 'ping' });
    }, 5000);
    current.onmessage = async ({ data }) => {
      if (ws !== current || !usable()) return;
      lastResponse = performance.now();
      try {
        if (typeof data === 'string') {
          const info = JSON.parse(data);
          if (info.busy) reason = 'occupied';
          if (typeof info.watching === 'boolean') mode(watching = info.watching);
          if (info.snapshot) snapshot(info.snapshot);
          if (typeof info.editable === 'boolean') focus(info.editable);
          return;
        }
        await paint(canvas, data, () => ws === current && usable());
        if (ws !== current || !usable()) return;
        clearTimeout(deadline);
        if (!rendered) status();
        rendered = true;
        attempt = 0;
        send({ op: 'ack' });
      } catch {
        current.close();
      }
    };
    current.onclose = event => {
      if (ws !== current) return;
      disconnect();
      if (!usable()) return;
      attempt++;
      const next = recovery(reason || event.reason, attempt);
      status(next.status, true);
      stopped = next.delay == null;
      if (!stopped) retry = setTimeout(connect, next.delay);
    };
  }
  const observer = new ResizeObserver(() => {
    clearTimeout(resize);
    resize = setTimeout(() => {
      const next = dimensions(canvas);
      if (!next) return disconnect();
      if (!ws && !retry && !stopped && usable()) return connect();
      if (size?.width === next.width && size?.height === next.height) return;
      size = next;
      send({ op: 'resize', ...next });
    }, 90);
  });
  observer.observe(canvas);
  function reconnect() {
    attempt = 0;
    stopped = false;
    status('connecting');
    connect();
  }
  reconnect();
  window.addEventListener('online', reconnect);
  return {
    reconnect,
    input(event) { if (rendered && !watching) send(event); },
    dispose() {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('online', reconnect);
      disconnect();
    }
  };
}
