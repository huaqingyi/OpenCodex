// 在本机隔离上下文安装单个代理；每个网页拥有独立端口命名空间。
export function mountRenderer(ipc, codecFactory, marker) {
  const original = ipc.emit, clients = new Map(), mirrors = new WeakMap();
  let live = true, expiry;
  const notify = (client, data) => globalThis.__ocNative(JSON.stringify({ client, ...data }));
  function localMirror(source) {
    if (mirrors.has(source)) return mirrors.get(source);
    const pair = new MessageChannel(); mirrors.set(source, pair.port2);
    pair.port1.addEventListener('message', event => source.postMessage(event.data, event.ports)); pair.port1.start();
    source.addEventListener('message', event => {
      const codec = codecFactory(localMirror, value => value);
      pair.port1.postMessage(codec.unpack(codec.pack(event.data)), event.ports.map(localMirror));
    }); source.start(); return pair.port2;
  }
  function createClient(id) {
    let next = 0, ended = false;
    const portIds = new WeakMap(), nativePorts = new Map(), remoteEnds = new Map(), listeners = new Map(), owned = new Set();
    const attachedPorts = new WeakSet();
    function observe(port, key) {
      portIds.set(port, key); nativePorts.set(key, port);
      const listener = event => notify(id, { op: 'port', key, body: codec.pack(event.data), transfers: event.ports.map(register) });
      port.addEventListener('message', listener); port.start(); listeners.set(port, listener);
    }
    function register(port) { if (ended) throw Error('网页连接已结束'); if (!portIds.has(port)) observe(port, 'native:' + (++next)); return portIds.get(port); }
    function lookup(key) {
      if (ended) throw Error('网页连接已结束');
      if (!remoteEnds.has(key)) { const pair = new MessageChannel(); owned.add(pair.port1); owned.add(pair.port2); observe(pair.port1, key); remoteEnds.set(key, pair.port2); }
      return remoteEnds.get(key);
    }
    const codec = codecFactory(register, lookup);
    function post(frame) {
      const port = nativePorts.get(frame.key);
      if (!port) throw Error('未知网页端口');
      port.postMessage(codec.unpack(frame.body), (frame.transfers || []).map(lookup));
    }
    return {
      emit(channel, args, transfers = []) { notify(id, { op: 'event', channel, body: codec.pack(args), transfers: transfers.map(register) }); },
      async accept(frame) {
        if (ended) throw Error('网页连接已结束');
        // 同一客户端的相邻端口帧共享一次桌面调用，仍逐一交给原始端口。禁止嵌套 IPC 或切换客户端。
        if (frame.op === 'ports') {
          if (!Array.isArray(frame.items) || frame.items.length > 64) throw Error('无效的端口批次');
          for (const item of frame.items) {
            if (item?.op !== 'port') continue;
            try { post(item); } catch { /* 已释放的端口不影响其他端口的消息。 */ }
          }
          return;
        }
        if (frame.op === 'port') return post(frame);
        // 批次只接受固定的单向通道。逐条保留次序与失败位置，不接受内嵌方法、频道和客户端。
        if (frame.op === 'scopes') {
          if (!Array.isArray(frame.items) || !frame.items.length || frame.items.length > 64)
            throw Error('无效的状态通知批次');
          const results = frame.items.map(body => {
            try {
              ipc.send('sentry-ipc.scope', ...codec.unpack(body));
              return null;
            } catch (error) {
              return error?.message || '状态通知发送失败';
            }
          });
          return codec.pack(results);
        }
        const args = codec.unpack(frame.body);
        if (frame.channel === 'codex_desktop:connect-app-host' && frame.method === 'postMessage') {
          // 同一端口只转交一次。重放挂载请求时保留原 RPC 连接，新端口仍可正常接管。
          const [port] = args[1];
          if (!attachedPorts.has(port)) {
            window.postMessage({ marker, action: 'attach', client: id }, location.origin, args[1]);
            attachedPorts.add(port);
          }
          return codec.pack(undefined);
        }
        if (frame.channel === 'codex_desktop:app-server-window-ready' || (frame.channel === 'codex_desktop:message-from-view' && args[0]?.type === 'ready')) return codec.pack(undefined);
        if (!['send','sendSync','invoke','postMessage'].includes(frame.method)) throw Error('不支持的 IPC 调用方式');
        return codec.pack(await ipc[frame.method](frame.channel, ...args));
      },
      dispose() {
        if (ended) return; ended = true;
        for (const [port, listener] of listeners) port.removeEventListener('message', listener);
        for (const port of owned) port.close();
        listeners.clear(); owned.clear(); nativePorts.clear(); remoteEnds.clear();
        window.postMessage({ marker, action: 'release', client: id }, location.origin);
      },
      inspect: () => ({ ports: nativePorts.size, owned: owned.size })
    };
  }
  // 无端口广播在多个网页中具有相同正文，只打包、序列化一次。出现内嵌端口时，
  // 必须回到各自的端口注册表，避免跨客户端复用同名端口。
  const needsPort = Symbol();
  const shared = codecFactory(() => { throw needsPort; }, () => { throw needsPort; });
  function broadcast(channel, args, transfers = []) {
    if (clients.size > 1 && !transfers.length) {
      let body;
      try { body = shared.pack(args); }
      catch (error) { if (error !== needsPort) throw error; }
      if (body) {
        const suffix = ',' + JSON.stringify({ op: 'event', channel, body, transfers: [] }).slice(1);
        for (const client of clients.keys())
          globalThis.__ocNative('{"client":' + JSON.stringify(client) + suffix);
        return;
      }
    }
    for (const client of clients.values()) client.emit(channel, args, transfers);
  }
  // 附着前已存在的 App Server 端口由本机解码并 ACK，只镜像其消息出口。
  function decoded(event) {
    if (event.isTrusted || event.source !== window || event.origin !== location.origin) return;
    broadcast('codex_desktop:message-for-view', [event.data]);
  }
  window.addEventListener('message', decoded);
  ipc.emit = function(channel, event, ...args) {
    if (!event || typeof event !== 'object' || ['codex_desktop:message-for-view','codex_desktop:app-server-window-port'].includes(channel)) return original.call(this, channel, event, ...args);
    broadcast(channel, args, event.ports || []);
    if (!event.ports?.length) return original.call(this, channel, event, ...args);
    const localEvent = Object.create(event); Object.defineProperty(localEvent, 'ports', { value: event.ports.map(localMirror) });
    return original.call(this, channel, localEvent, ...args);
  };
  const runtime = {
    owner: marker,
    // 仅预读无切换参数、无端口的启动信息，逐页获取，不创建额外网页身份。
    bootstrap() {
      if (!live) return;
      const noPorts = () => { throw Error('启动信息包含端口'); };
      const value = ipc.sendSync('codex_desktop:get-preload-bootstrap-info', false);
      if (value && typeof value === 'object') return codecFactory(noPorts, noPorts).pack(value);
    },
    async receive(frame) {
      if (frame.op === 'release') { clients.get(frame.client)?.dispose(); clients.delete(frame.client); return; }
      if (!live) throw Error('本机接入租约已失效');
      if (typeof frame.client !== 'string' || !frame.client) throw Error('缺少网页身份');
      if (!clients.has(frame.client)) clients.set(frame.client, createClient(frame.client));
      return clients.get(frame.client).accept(frame);
    },
    renew() { if (!live) throw Error('本机接入租约已失效'); clearTimeout(expiry); expiry = setTimeout(() => runtime.dispose(), 8000); },
    dispose() {
      if (!live) return; live = false; clearTimeout(expiry);
      for (const client of clients.values()) client.dispose(); clients.clear();
      window.removeEventListener('message', decoded); ipc.emit = original;
      window.postMessage({ marker, action: 'shutdown' }, location.origin);
    },
    inspect: () => ({ live, clients: [...clients].map(([id, client]) => ({ id, ...client.inspect() })) })
  };
  globalThis.__ocRenderer = runtime; runtime.renew(); return { installed: true };
}
