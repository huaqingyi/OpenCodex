import { t } from './i18n.mjs';
import { watchConnection } from './liveness.mjs';
import { decodeMessage, encodeMessage, supportsGzip } from './websocket-codec.mjs';

// 只标记会话换代取消的请求，普通断线和宿主返回的错误仍按原流程处理。
export class SessionReplacedError extends Error {}

// 下行覆盖网关的整段重放窗口，上行同时限制未确认序号和未完成调用。
const frameLimit = 4352, memoryLimit = 72 * 1024 * 1024;
const maxPending = 4096;

// 网页会话独立于 WebSocket。恢复握手按原序号补传，已确认的请求不会重复发送。
export function createSession(id, next, recovery) {
  const pending = new Map(), outbound = new Map();
  let retained = 0, inFlight = 0;
  const pressure = () => Error(t('browser.connection.backlog'));
  let socket, receive, fault, disconnected, generation, ackTimer, connectTimer;
  let received = 0, sent = 0, acknowledged = 0, online = false, closed = false, reset = false;
  const rejectPending = (ErrorType = Error) => {
    for (const request of pending.values()) request.reject(new ErrorType(t('browser.connection.sessionDisconnected')));
    pending.clear();
    outbound.clear();
    retained = inFlight = 0;
  };
  const acknowledge = through => {
    if (!Number.isSafeInteger(through) || through <= acknowledged || through > sent) return;
    acknowledged = through;
    for (const seq of outbound.keys()) {
      if (seq > through) break;
      retained -= outbound.get(seq).length * 2;
      outbound.delete(seq);
    }
  };
  let write, flush, monitor, discard;
  let offerGzip = recovery && supportsGzip() && new URLSearchParams(location.search).get('oc_plain') !== '1';
  // 只合并同类相邻消息。普通 IPC、不同类型、断开和卸载都是必须先交付的边界。
  let portBatch = false, scopeBatch = false, timer, items = [], size = 0;
  function flushBatch() {
    if (!items.length) return;
    const first = items[0];
    try { flushItems(); }
    catch (error) {
      // 定时批次没有同步调用者，失败时也必须结算全部原始请求并通知页面。
      if (first.op === 'ipc') {
        const request = pending.get(first.id);
        pending.delete(first.id);
        request?.reject(error);
      }
      fault(error.message);
    }
  }
  function flushItems() {
    clearTimeout(timer);
    const batch = items;
    items = [];
    size = 0;
    if (batch.length === 1) return submit(batch[0]);
    if (batch[0].op === 'port') return submit({ op: 'ports', items: batch });
    // 桌面仍逐条接收状态通知，按下标还原每次调用的成功、异常和会话替换。
    const id = batch[0].id;
    const requests = batch.map(item => {
      const request = pending.get(item.id);
      pending.delete(item.id);
      return request;
    });
    pending.set(id, {
      resolve(errors) {
        if (!Array.isArray(errors) || errors.length !== requests.length) {
          for (const request of requests) request.reject(Error(t('browser.connection.disconnected')));
          return;
        }
        requests.forEach((request, i) => errors[i] == null
          ? request.resolve() : request.reject(Error(errors[i])));
      },
      reject(error) { for (const request of requests) request.reject(error); }
    });
    submit({ op: 'scopes', id, items: batch.map(item => item.body) });
  }
  function send(frame) {
    const scope = scopeBatch && frame.op === 'ipc' && frame.method === 'send' &&
      frame.channel === 'sentry-ipc.scope' && pending.has(frame.id);
    if (!closed && ((portBatch && frame.op === 'port') || scope)) {
      if (items.length && items[0].op !== frame.op) flushBatch();
      // 按序列化长度限制批次；大帧单独发送，保留原来的消息大小上限。
      const length = JSON.stringify(frame).length;
      if (length + size > 65536) flushBatch();
      if (length < 65536) {
        if (!items.length) timer = setTimeout(flushBatch, 3);
        items.push(frame);
        size += length;
        if (items.length === 64) flushBatch();
        return;
      }
    }
    flushBatch();
    submit(frame);
  }
  function submit(frame) {
    if (closed || (!recovery && (!socket || socket.readyState >= 2))) throw Error(t('browser.connection.disconnected'));
    if (!recovery && online) {
      socket.send(JSON.stringify(frame));
      return;
    }
    // 入队时只保存不可变快照。正在压缩的队列与重放队列共用同一份字符串。
    const seq = sent + 1;
    const text = JSON.stringify(recovery ? { ...frame, seq, ack:received } : frame);
    const bytes = text.length * 2;
    if (outbound.size >= frameLimit || retained + bytes > memoryLimit) throw pressure();
    sent = seq;
    retained += bytes;
    outbound.set(seq, text);
    if (online) write(seq, text);
  }
  function replaceSession() {
    reset = generation != null || reset;
    generation = undefined;
    received = sent = acknowledged = 0;
    rejectPending(SessionReplacedError);
  }
  function loseSocket(current, code) {
    if (socket !== current) return;
    monitor?.dispose();
    monitor = undefined;
    socket = undefined;
    discard?.();
    write = flush = discard = undefined;
    online = false;
    flushBatch();
    portBatch = scopeBatch = false;
    if (connectTimer !== undefined) clearTimeout(connectTimer);
    if (ackTimer !== undefined) clearTimeout(ackTimer);
    connectTimer = ackTimer = undefined;
    if (code === 4003 && recovery) {
      if (generation) replaceSession();
      id = crypto.randomUUID();
    }
    if (closed || !recovery) rejectPending();
    if (!closed || !recovery) disconnected(code);
  }
  function connect() {
    if (closed || (socket && socket.readyState < 2)) return;
    let query = 'client=' + encodeURIComponent(id);
    if (recovery) {
      query += '&resume=' + received;
      if (offerGzip) {
        query += '&codec=gzip1&frames=1';
        // 仅声明本次连接具备 UTF-8 还原能力。恢复重放仍从网关原始帧重新编码。
        if (typeof TextEncoder === 'function') query += '&textBytes=1';
      }
      if (generation) query += '&generation=' + encodeURIComponent(generation);
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = socket = new WebSocket(`${protocol}//${location.host}/oc/events?${query}`);
    // 移动网络切换时握手也可能一直停在 CONNECTING。主动移交恢复流程，
    // 不等待浏览器发出延迟到达的 close 事件。
    function expireHandshake() {
      if (socket !== current || online || closed) return;
      loseSocket(current, 4000);
      current.close(4000);
    }
    if (recovery) {
      connectTimer = setTimeout(expireHandshake, 12000);
    }
    // 队列只属于本次连接。即使压缩尚未完成，重连也能从原始队列按序补发
    let gzip = false, frameBatch = false;
    // 文本直接处理。只有异步解压时才缓存后到的消息，断开后立即释放排队的 Blob。
    const inbox = new Map();
    let decoding = false, queuedBytes = 0, receivedIndex = 0;
    // outbound 等待网关确认，unsent 只保留本连接还未交给 WebSocket 的序列化快照
    const unsent = new Map();
    discard = () => { unsent.clear(); inbox.clear(); queuedBytes = 0; };
    async function drain() {
      for (const [seq, text] of unsent) {
        const encoded = encodeMessage(text);
        const data = typeof encoded === 'string' ? encoded : await encoded;
        if (socket !== current || closed || current.readyState !== 1) return;
        current.send(data);
        unsent.delete(seq);
      }
    }
    write = (seq, text) => {
      if (!gzip) {
        // 已分配序号后交由同代连接恢复，不把可能进入发送缓冲的帧报成未发送。
        try { current.send(text); }
        catch { retry(false); }
        return;
      }
      const idle = unsent.size === 0;
      unsent.set(seq, text);
      // 同一时间只允许一个发送循环，后来的小消息不能越过正在压缩的大消息
      if (idle) void drain().catch(() => current.close(4000));
    };
    flush = () => {
      // beforeunload 不能等待压缩完成，主动关闭时按序交付剩余原文
      for (const text of unsent.values()) {
        if (current.readyState !== 1) break;
        current.send(text);
      }
      unsent.clear();
    };
    current.onopen = () => {
      if (socket !== current || closed) return;
      if (recovery) {
        // TCP 握手后还要等待网关确认网页会话。
        clearTimeout(connectTimer);
        connectTimer = setTimeout(expireHandshake, 10000);
        return;
      }
      online = true;
      for (const text of outbound.values()) current.send(text);
      outbound.clear();
      retained = 0;
    };
    const handlePacket = packet => {
      try {
        monitor?.receive(packet);
        // 兼容网关旧版发送的裸事件；可恢复会话仍须等确认后才发送队列。
        if (!recovery || (generation == null && !['session', 'frame', 'ack'].includes(packet.op))) {
          void receive(packet).catch(error => fault(error.message));
          return;
        }
        if (packet.op === 'session') {
          clearTimeout(connectTimer);
          if (reset || (generation && generation !== packet.generation)) replaceSession();
          gzip = offerGzip && Object.hasOwn(packet, 'codec') && packet.codec === 'gzip1';
          frameBatch = gzip && Object.hasOwn(packet, 'frameBatch') && packet.frameBatch === true;
          portBatch = Object.hasOwn(packet, 'portBatch') && packet.portBatch === true;
          scopeBatch = Object.hasOwn(packet, 'scopeBatch') && packet.scopeBatch === true;
          generation = packet.generation;
          acknowledge(packet.ack);
          online = true;
          // 仅新网关声明支持探测。旧连接的超时回调不能打断新的会话。
          if (Object.hasOwn(packet, 'probe') && packet.probe === true && !monitor) {
            monitor = watchConnection(current, () => {
              if (socket !== current || closed) return;
              loseSocket(current, 4000);
              current.close(4000);
            });
          }
          for (const [seq, text] of outbound) {
            write(seq, text);
            if (socket !== current) return;
          }
          recovery.connected(reset);
          reset = false;
        } else if (packet.op === 'ack') {
          acknowledge(packet.ack);
        } else if (packet.op === 'frame' && online && packet.seq > received + 1) {
          // 有缺口不能继续消费后面的事件，回到最后一次成功交付的序号。
          retry(false);
        } else if (packet.op === 'frame' && packet.seq === received + 1 && online) {
          received = packet.seq;
          void receive(packet.value).catch(error => fault(error.message));
          // 合并连续下行帧的确认，空闲网页也会及时释放网关历史。
          ackTimer ??= setTimeout(() => {
            ackTimer = undefined;
            if (online) current.send(JSON.stringify({ op: 'ack', ack: received }));
          }, 25);
        }
      } catch (error) {
        fault(error.message);
      }
    };
    function retry(plain) {
      if (socket !== current || closed) return;
      if (plain) offerGzip = false;
      loseSocket(current, 4000);
      current.close(4000);
    }
    function consume(text) {
      const packet = JSON.parse(text);
      if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
        throw new TypeError('Invalid WebSocket message');
      }
      if (packet.op !== 'frames') return handlePacket(packet);
      // 整批先检查边界，再按原序交付。任何缺口都立即终止，按已确认的位置恢复单帧。
      if (!frameBatch || !online || !Array.isArray(packet.items) ||
          packet.items.length < 2 || packet.items.length > 32 ||
          !packet.items.every(item => item?.op === 'ack' ? Number.isSafeInteger(item.ack) :
            item?.op === 'frame' && Number.isSafeInteger(item.seq) && Object.hasOwn(item, 'value'))) {
        throw new TypeError('Invalid WebSocket batch');
      }
      for (const item of packet.items) {
        if (socket !== current || closed || !online) break;
        handlePacket(item);
      }
    }
    async function unpackInbox() {
      decoding = true;
      try {
        for (const [index,{data,bytes}] of inbox) {
          if (socket !== current || closed) return;
          const text = typeof data === 'string' ? data : await decodeMessage(data);
          if (socket !== current || closed) return;
          consume(text);
          if (socket !== current || closed) return;
          queuedBytes -= bytes;
          inbox.delete(index);
        }
      } catch { retry(true); }
      finally { decoding = false; }
    }
    current.onmessage = ({data}) => {
      if (socket !== current || closed) return;
      if (!gzip || (!decoding && typeof data === 'string')) {
        try { consume(data); }
        catch (error) {
          if (recovery) retry(gzip);
          else fault(error.message);
        }
        return;
      }
      const bytes = typeof data === 'string' ? data.length * 2 : data.size;
      if (inbox.size >= frameLimit || queuedBytes + bytes > memoryLimit) {
        // 未处理帧不确认。改用同步文本恢复，避免在慢设备上再次积压解压工作。
        retry(true);
        return;
      }
      inbox.set(++receivedIndex, {data,bytes});
      queuedBytes += bytes;
      if (!decoding) void unpackInbox();
    };
    current.onclose = event => {
      if (socket === current && gzip && event.code === 1007) offerGzip = false;
      loseSocket(current, event.code);
    };
  }
  return {
    send,
    connect,
    interrupt() {
      if (!socket || closed) return;
      const current = socket;
      loseSocket(current, 4000);
      current.close(4000);
    },
    get id() { return id; },
    get generation() { return generation; },
    get readyState() { return online ? 1 : socket?.readyState === 0 ? 0 : 3; },
    request(frame) {
      if (closed || (!recovery && (!socket || socket.readyState >= 2))) return Promise.reject(Error(t('browser.connection.sessionDisconnected')));
      return new Promise((resolve, reject) => {
        const sequence = next();
        if (inFlight >= maxPending) { reject(pressure()); return; }
        inFlight++;
        const request = {
          resolve(value) { inFlight--; resolve(value); },
          reject(error) { inFlight--; reject(error); }
        };
        pending.set(sequence, request);
        try { send({ ...frame, id: sequence }); }
        catch (error) { pending.delete(sequence); request.reject(error); }
      });
    },
    reply(frame, unpack) {
      const request = pending.get(frame.id);
      if (!request) return;
      pending.delete(frame.id);
      try { frame.error ? request.reject(Error(frame.error)) : request.resolve(unpack(frame.value)); }
      catch (error) { request.reject(error); }
    },
    listen(onReceive, onFault, onDisconnected) {
      receive = onReceive;
      fault = onFault;
      disconnected = onDisconnected;
      connect();
    },
    close() {
      if (closed) return;
      flushBatch();
      closed = true;
      monitor?.dispose();
      monitor = undefined;
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (ackTimer !== undefined) clearTimeout(ackTimer);
      try {
        if (online) flush();
      } finally {
        discard?.();
        rejectPending();
        socket?.close(1000);
      }
    }
  };
}
