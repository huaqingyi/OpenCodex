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

export function previewChannel({ canvas, route, getClientId, status, snapshot, focus }) {
  let ws, retry, pulse, resize, attempt = 0, disposed = false, rendered = false;
  let lastResponse, busy, size;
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
    busy = false;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = ws = new WebSocket(protocol + '//' + location.host +
      '/oc/browser?client=' + encodeURIComponent(getClientId()));
    current.binaryType = 'arraybuffer';
    lastResponse = performance.now();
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
          if (info.busy) busy = true;
          if (info.snapshot) snapshot(info.snapshot);
          if (typeof info.editable === 'boolean') focus(info.editable);
          return;
        }
        await paint(canvas, data, () => ws === current && usable());
        if (ws !== current || !usable()) return;
        if (!rendered) status();
        rendered = true;
        attempt = 0;
        send({ op: 'ack' });
      } catch {
        current.close();
      }
    };
    current.onclose = () => {
      if (ws !== current) return;
      disconnect();
      if (!usable()) return;
      attempt++;
      status(busy ? 'busy' : attempt >= 5 ? 'disconnected' : 'waiting', true);
      // 忙碌时让出原生标签，重连有次数上限，手动重试或恢复网络可重新开始。
      if (attempt < 9)
        retry = setTimeout(connect, Math.min(5000, (busy ? 900 : 220) * 2 ** (attempt - 1)));
    };
  }
  const observer = new ResizeObserver(() => {
    clearTimeout(resize);
    resize = setTimeout(() => {
      const next = dimensions(canvas);
      if (!next) return disconnect();
      if (!ws && !retry && usable()) return connect();
      if (size?.width === next.width && size?.height === next.height) return;
      size = next;
      send({ op: 'resize', ...next });
    }, 90);
  });
  observer.observe(canvas);
  function reconnect() {
    attempt = 0;
    status('connecting');
    connect();
  }
  reconnect();
  window.addEventListener('online', reconnect);
  return {
    reconnect,
    input(event) { if (rendered) send(event); },
    dispose() {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('online', reconnect);
      disconnect();
    }
  };
}
