import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { gzipSync, gunzipSync } from 'node:zlib';
import { decodeMessage, encodeMessage } from '../src/browser/websocket-codec.mjs';
import { loadModule, settle } from './fixtures/module.mjs';

const large = '你好，OpenCodex 🪟'.repeat(500);

test('按 UTF-8 字节选择压缩，拒绝截断数据和超出解压上限的消息', async () => {
  const short = '中'.repeat(341);
  assert.equal(await encodeMessage(short), short);
  const packed = await encodeMessage(short + 'x');
  assert.equal(gunzipSync(packed).toString(), short + 'x');
  const data = gzipSync(large);
  assert.equal(await decodeMessage(new Blob([data]), Buffer.byteLength(large)), large);
  await assert.rejects(decodeMessage(new Blob([data]), Buffer.byteLength(large) - 1), RangeError);
  await assert.rejects(decodeMessage(new Blob([data.subarray(0, -1)])));
});

// 模拟浏览器的默认二进制事件类型 Blob，直接运行正式会话模块
async function browser(t, overrides = {}) {
  let socket;
  const received = [];
  const disconnected = [];
  class Socket {
    frames = [];
    closes = [];
    readyState = 1;
    constructor(url) {
      this.url = new URL(url);
      socket = this;
    }
    send(frame) {
      assert.equal(this.readyState, 1);
      this.frames.push(frame);
    }
    close(code) {
      this.closes.push(code);
      this.readyState = 3;
      this.onclose({ code });
    }
    deliver(data) { this.onmessage({ data }); }
    handshake(codec, probe, portBatch, scopeBatch) {
      this.onopen();
      this.deliver(JSON.stringify({ op: 'session', generation: 'first', ack: 0, codec, probe, portBatch, scopeBatch }));
    }
  }
  const { module, context } = await loadModule('../../src/browser/session.mjs', {
    WebSocket: Socket, location: new URL('http://localhost/'), setTimeout, clearTimeout,
    Blob, Response, CompressionStream, DecompressionStream, TextDecoder, URLSearchParams, ...overrides
  });
  let sequence = 0;
  const session = module.createSession('web', () => ++sequence, { connected() {} });
  // 正式网页的 fault 只展示提示，不会抛异常触发重连
  const faults = [];
  session.listen(async value => received.push(value), message => faults.push(message), code => disconnected.push(code));
  t.after(() => assert.deepEqual(faults, []));
  t.after(() => session.close());
  return { session, received, disconnected, context, get socket() { return socket; } };
}

async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('等待网页传输超时');
    await settle();
  }
}

test('旧浏览器或网关未协商时继续使用文本，压缩失败也回退到文本', async t => {
  const legacy = await browser(t, { DecompressionStream: undefined });
  assert.equal(legacy.socket.url.searchParams.has('codec'), false);
  const plain = await browser(t, { location: new URL('http://localhost/?oc_plain=1') });
  assert.equal(plain.socket.url.searchParams.has('codec'), false);
  const page = await browser(t);
  assert.equal(page.socket.url.searchParams.get('codec'), 'gzip1');
  page.socket.handshake();
  page.session.send({ value: large });
  assert.equal(JSON.parse(page.socket.frames[0]).value, large);

  const broken = await browser(t, { CompressionStream: class { constructor() { throw Error(); } } });
  broken.socket.handshake('gzip1');
  broken.session.send({ value: large });
  await until(() => broken.socket.frames.length);
  assert.equal(JSON.parse(broken.socket.frames[0]).value, large);
});

test('旧网关没有明确确认 codec 时忽略原型上的同名属性', async t => {
  const page = await browser(t);
  vm.runInContext("Object.prototype.codec = 'gzip1'", page.context);
  page.socket.handshake();
  page.session.send({ value: large });
  await until(() => page.socket.frames.length);
  assert.equal(typeof page.socket.frames[0], 'string');
});

test('已协商连接按序收发混合帧，重连后只补发未确认消息', async t => {
  const page = await browser(t);
  const { socket, session } = page;
  session.send({ value: large });
  socket.handshake('gzip1');
  session.send({ value: 'second' });
  socket.deliver(new Blob([gzipSync(JSON.stringify({ op: 'frame', seq: 1, value: large }))]));
  socket.deliver(JSON.stringify({ op: 'ack', ack: 1 }));
  socket.deliver(JSON.stringify({ op: 'frame', seq: 2, value: 'second' }));
  const messages = () => socket.frames.filter(data => typeof data !== 'string' || JSON.parse(data).seq);
  await until(() => page.received.length === 2 && messages().length === 2);
  assert.deepEqual(page.received, [large, 'second']);
  const sent = messages().map(data => JSON.parse(typeof data === 'string' ? data : gunzipSync(data)));
  assert.deepEqual(sent.map(frame => frame.seq), [1, 2]);
  assert.equal(sent[0].value, large);
  assert.equal(typeof messages()[0], 'object');
  assert.equal(typeof messages()[1], 'string');

  session.interrupt();
  session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'), '2');
  page.socket.handshake();
  assert.deepEqual(page.socket.frames.map(data => JSON.parse(data).seq), [2]);
});

test('损坏的压缩帧不推进确认位置，重连时降级并重放', async t => {
  const page = await browser(t);
  page.socket.handshake('gzip1');
  page.socket.deliver(new Blob(['invalid']));
  page.socket.deliver(JSON.stringify({ op: 'frame', seq: 1, value: 'stale' }));
  await until(() => page.disconnected.length);
  page.session.connect();
  assert.equal(page.socket.url.searchParams.has('codec'), false);
  assert.equal(page.socket.url.searchParams.get('resume'), '0');
  page.socket.handshake();
  page.socket.deliver(JSON.stringify({ op: 'frame', seq: 1, value: 'replayed' }));
  await settle();
  assert.deepEqual(page.received, ['replayed']);
});

test('gzip 解压后不是 JSON 时，从最后成功接收的位置恢复文本传输', async t => {
  const page = await browser(t);
  page.socket.handshake('gzip1');
  page.socket.deliver(JSON.stringify({ op: 'frame', seq: 1, value: 'first' }));
  page.socket.deliver(new Blob([gzipSync('invalid json')]));
  page.socket.deliver(JSON.stringify({ op: 'frame', seq: 3, value: 'later' }));
  await until(() => page.disconnected.length);
  page.session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'), '1');
  assert.equal(page.socket.url.searchParams.has('codec'), false);
  assert.deepEqual(page.received, ['first']);
});

// 暂停压缩结果的返回，确保关闭动作发生在 WebSocket.send 之前
async function duringCompression(t) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  class DelayedResponse extends Response {
    async arrayBuffer() {
      const data = await super.arrayBuffer();
      started.resolve();
      await release.promise;
      return data;
    }
  }
  const page = await browser(t, { Response: DelayedResponse });
  page.socket.handshake('gzip1');
  return { page, started: started.promise, release: release.resolve };
}

test('小消息立即提交，主动关闭不重复发送已提交但未确认的消息', async t => {
  const { session, socket } = await browser(t);
  socket.handshake('gzip1');
  session.send({ value: 'small' });
  assert.equal(socket.frames.length, 1);
  session.close();
  session.close();
  await settle();
  assert.deepEqual(socket.frames.map(text => JSON.parse(text).seq), [1]);
  assert.deepEqual(socket.closes, [1000]);
});

test('压缩未完成时主动关闭，按序同步发送尚未提交的原文且不重复发送', async t => {
  const { page, started, release } = await duringCompression(t);
  const { session, socket } = page;
  session.send({ value: 'first' });
  session.send({ value: large });
  await started;
  const last = { value: 'last' };
  session.send(last);
  last.value = 'changed';
  assert.equal(socket.frames.length, 1);
  session.close();
  assert.equal(socket.frames.length, 3);
  assert.deepEqual(socket.closes, [1000]);
  release();
  await settle();
  assert.deepEqual(socket.frames.map(text => {
    const { seq, value } = JSON.parse(text);
    return [seq, value];
  }), [[1, 'first'], [2, large], [3, 'last']]);
  assert.deepEqual(page.disconnected, []);
});

test('主动关闭不重发已经交给 WebSocket 的压缩消息', async t => {
  const { session, socket } = await browser(t);
  socket.handshake('gzip1');
  session.send({ value: large });
  await until(() => socket.frames.length);
  session.close();
  assert.equal(socket.frames.length, 1);
  assert.equal(JSON.parse(gunzipSync(socket.frames[0])).value, large);
});

test('压缩期间离线只在恢复握手后补发，不向原连接强制提交', async t => {
  const { page, started, release } = await duringCompression(t);
  const old = page.socket;
  page.session.send({ value: large });
  await started;
  page.session.send({ value: 'last' });
  page.session.interrupt();
  assert.deepEqual(old.closes, [4000]);
  page.session.connect();
  assert.deepEqual(page.socket.frames, []);
  page.socket.handshake();
  release();
  await settle();
  assert.deepEqual(old.frames, []);
  assert.deepEqual(page.socket.frames.map(text => JSON.parse(text).seq), [1, 2]);
});

test('握手前或连接已开始关闭时不强制发送', async t => {
  const waiting = await browser(t);
  waiting.session.send({ value: 'waiting' });
  waiting.session.close();
  assert.deepEqual(waiting.socket.frames, []);
  const { page, started, release } = await duringCompression(t);
  page.session.send({ value: large });
  await started;
  page.socket.readyState = 2;
  page.session.close();
  release();
  await settle();
  assert.deepEqual(page.socket.frames, []);
});

test('压缩期间断线，旧任务不能越过新握手或重复发送', async t => {
  const { page, started, release } = await duringCompression(t);
  const old = page.socket;
  page.session.send({ value: large });
  await started;
  old.close(1007);
  page.session.connect();
  assert.equal(page.socket.url.searchParams.has('codec'), false);
  page.socket.handshake();
  release();
  await settle();
  assert.deepEqual(old.frames, []);
  assert.deepEqual(page.socket.frames.map(data => JSON.parse(data).seq), [1]);
});

test('重连后旧连接的解压错误不会使新连接降级', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  class DelayedBlob extends Blob {
    stream() {
      started.resolve();
      return new ReadableStream({
        async start(controller) {
          await release.promise;
          controller.error(new Error('stale'));
        }
      });
    }
  }
  const page = await browser(t);
  page.socket.handshake('gzip1');
  page.socket.deliver(new DelayedBlob(['stale']));
  await started.promise;
  page.session.interrupt();
  page.session.connect();
  page.socket.handshake('gzip1');
  release.resolve();
  page.socket.deliver(new Blob([gzipSync(JSON.stringify({ op: 'frame', seq: 1, value: large }))]));
  await until(() => page.received.length);
  assert.deepEqual(page.received, [large]);
  assert.deepEqual(page.disconnected, [4000]);
  page.session.interrupt();
  page.session.connect();
  assert.equal(page.socket.url.searchParams.get('codec'), 'gzip1');
  assert.equal(page.socket.url.searchParams.get('resume'), '1');
});

test('升级请求卡住时主动断开，旧连接迟到的回调不能影响新握手', async t => {
  const timers = new Set();
  const page = await browser(t, {
    setTimeout: fn => { timers.add(fn); return fn; },
    clearTimeout: fn => timers.delete(fn)
  });
  const stale = page.socket;
  stale.readyState = 0;
  const expire = [...timers][0];
  expire();
  assert.deepEqual(page.disconnected, [4000]);
  page.session.connect();
  page.socket.handshake();
  stale.onopen();
  expire();
  assert.equal(page.session.readyState, 1);
  assert.equal(timers.size, 0);
  assert.deepEqual(page.disconnected, [4000]);
});

// 直接驱动网页生命周期，独立推进握手、空闲和探测三个时钟。
async function mobile(t) {
  const document = Object.assign(new EventTarget(), { hidden: false });
  const window = new EventTarget();
  const timers = new Map();
  const page = await browser(t, {
    document, window,
    setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; },
    clearTimeout: fn => timers.delete(fn)
  });
  const visible = active => {
    document.hidden = !active;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const tick = delay => {
    const callback = [...timers].find(([, ms]) => ms === delay)?.[0];
    assert.ok(callback);
    timers.delete(callback);
    callback();
  };
  return { page, window, visible, timers, tick };
}

test('恢复到前台会主动检查连接，后台暂停计时，同一次唤醒只发送一次探测', async t => {
  const { page, visible, window, timers, tick } = await mobile(t);
  const { socket, session } = page;
  socket.handshake('gzip1', true);
  visible(false);
  window.dispatchEvent(new Event('online'));
  assert.equal(timers.size, 0);
  visible(true);
  window.dispatchEvent(new Event('online'));
  assert.deepEqual(socket.frames.map(text => JSON.parse(text)), [{ op: 'probe' }]);
  socket.deliver('{"op":"alive"}');
  await settle();
  assert.deepEqual([...timers.values()], [25000]);
  tick(25000);
  visible(false);
  assert.equal(timers.size, 0);
  assert.deepEqual(page.disconnected, []);
  session.close();
  visible(true);
  assert.equal(timers.size, 0);
  assert.equal(socket.frames.length, 2);
});

test('切回手机时无响应会恢复原会话，只补发未确认消息，旧超时不影响新连接', async t => {
  const { page, visible, timers, tick } = await mobile(t);
  const { socket, session } = page;
  socket.handshake(undefined, true);
  session.send({ value: 'sent' });
  socket.deliver('{"op":"ack","ack":1}');
  socket.deliver('{"op":"frame","seq":1,"value":"first"}');
  visible(false);
  visible(true);
  session.send({ value: 'pending' });
  const stale = [...timers].find(([, ms]) => ms === 8000)[0];
  tick(8000);
  assert.deepEqual(page.disconnected, [4000]);
  assert.equal(timers.size, 0);
  session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'), '1');
  assert.equal(page.socket.url.searchParams.get('generation'), 'first');
  page.socket.handshake(undefined, true);
  stale();
  socket.deliver('{"op":"alive"}');
  assert.equal(session.readyState, 1);
  assert.deepEqual(page.socket.frames.map(v => JSON.parse(v)), [{ value: 'pending', seq: 2, ack: 1 }]);
  assert.deepEqual(page.received, ['first']);
  assert.deepEqual(page.disconnected, [4000]);
});

test('连续端口帧合并交付，遇到 IPC 先按序发送，重连不重放已确认批次', async t => {
  const page = await browser(t);
  const { session, socket } = page;
  socket.handshake(undefined, false, true);
  const frame = n => ({ op: 'port', key: 'a', body: n });
  session.send(frame(1));
  session.send(frame(2));
  session.send({ op: 'ipc', channel: 'barrier' });
  const sent = socket.frames.map(JSON.parse);
  assert.deepEqual(sent.map(f => f.op), ['ports', 'ipc']);
  assert.deepEqual(sent[0].items, [frame(1), frame(2)]);
  socket.deliver(JSON.stringify({op:'ack', ack:1}));
  session.send(frame(3));
  session.interrupt();
  session.connect();
  page.socket.handshake(undefined, false, true);
  assert.deepEqual(page.socket.frames.map(data => JSON.parse(data).seq), [2, 3]);
  session.send(frame(4));
  session.send(frame(5));
  session.close();
  assert.deepEqual(JSON.parse(page.socket.frames.at(-1)).items, [frame(4), frame(5)]);
});

test('旧网关沿用单条端口消息，支持批次时按上限拆分', async t => {
  const legacy = await browser(t);
  legacy.socket.handshake();
  const frame = {op:'port', key:'a', body:1};
  legacy.session.send(frame);
  legacy.session.send(frame);
  assert.deepEqual(legacy.socket.frames.map(s => JSON.parse(s).op), ['port', 'port']);
  const page = await browser(t);
  page.socket.handshake(undefined, false, true);
  for (let i=0;i<65;i++) page.session.send(frame);
  await until(() => page.socket.frames.length === 2);
  assert.equal(JSON.parse(page.socket.frames[0]).items.length, 64);
  assert.equal(JSON.parse(page.socket.frames[1]).op, 'port');
});

test('相邻状态通知保留单项失败和交错的端口顺序，换代时拒绝整批未完成调用', async t => {
  const { session, socket } = await browser(t);
  const scope = n => session.request({ op:'ipc', method:'send', channel:'sentry-ipc.scope', body:n });
  socket.handshake(undefined, false, true, true);
  const a = scope(1), b = assert.rejects(scope(2), /scope failed/);
  session.send({ op:'port', key:'a', body:3 });
  const c = scope(4);
  session.send({ op:'route' });
  const wire = socket.frames.map(JSON.parse);
  assert.deepEqual(wire.map(f => f.op), ['scopes', 'port', 'ipc', 'route']);
  assert.deepEqual(wire[0].items, [1,2]);
  session.reply({ id:wire[0].id, value:[null,'scope failed'] }, value => value);
  session.reply({ id:wire[2].id }, () => undefined);
  await Promise.all([a,b,c]);
  const pending = [scope(5),scope(6)].map(p => assert.rejects(p, /连接会话已断开/));
  session.close();
  await Promise.all(pending);
});

test('未协商状态通知批次的旧网关继续逐条收取请求', async t => {
  const { session, socket } = await browser(t);
  socket.handshake(undefined, false, true);
  const scope = {op:'ipc', method:'send', channel:'sentry-ipc.scope', body:1};
  const pending = [session.request(scope), session.request(scope)];
  assert.deepEqual(socket.frames.map(v => JSON.parse(v).op), ['ipc','ipc']);
  for (const v of socket.frames) session.reply(JSON.parse(v), () => undefined);
  await Promise.all(pending);
});

// 异步解压停住时验证上限。仅已交付的第一帧可以确认，后续按序重放。
test('下行积压时释放旧队列并从已消费序号继续，迟到的解压不会重复交付', async t => {
  const gate = Promise.withResolvers();
  class StalledBlob extends Blob {
    stream() {
      return new ReadableStream({ async start(controller) {
        await gate.promise;
        controller.enqueue(gzipSync(JSON.stringify({op:'frame',seq:2,value:'late'})));
        controller.close();
      } });
    }
  }
  const page = await browser(t);
  const {session,socket} = page;
  socket.handshake('gzip1');
  socket.deliver(JSON.stringify({op:'frame',seq:1,value:'ready'}));
  socket.deliver(new StalledBlob(['hold']));
  for (let i=3; i<5000; i++) socket.deliver(JSON.stringify({op:'frame',seq:i,value:i}));
  assert.deepEqual(page.disconnected,[4000]);
  session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'),'1');
  assert.equal(page.socket.url.searchParams.has('codec'),false);
  page.socket.handshake();
  page.socket.deliver(JSON.stringify({op:'frame',seq:2,value:'replayed'}));
  gate.resolve();
  await settle();
  assert.deepEqual(page.received,['ready','replayed']);
});

test('上行饱和不覆盖已排队帧，确认后恢复发送且重连复用首次快照', async t => {
  const page = await browser(t);
  const {session,socket} = page;
  socket.handshake();
  const item = {value:'first'};
  session.send(item);
  item.value='mutated';
  for (let i=1; i<4352; i++) session.send({value:i});
  assert.throws(()=>session.send({value:'refused'}),/未发出/);
  assert.equal(socket.frames.length,4352);
  session.interrupt();
  session.connect();
  page.socket.handshake();
  assert.equal(JSON.parse(page.socket.frames[0]).value,'first');
  page.socket.deliver(JSON.stringify({op:'ack',ack:4352}));
  session.send({value:'next'});
  assert.equal(JSON.parse(page.socket.frames.at(-1)).seq,4353);
});

test('请求等待上限按原始调用计算，损坏回复结算本请求并释放名额', async t => {
  const page = await browser(t);
  const {session,socket} = page;
  socket.handshake(undefined,false,false,true);
  const scope = () => session.request({op:'ipc',channel:'sentry-ipc.scope',method:'send',body:'a'});
  const pending = Array.from({length:4096},()=>scope());
  const all = Promise.allSettled(pending);
  await assert.rejects(scope(),/未发出/);
  const first = JSON.parse(socket.frames[0]);
  session.reply({id:first.id},()=>{throw Error('bad reply');});
  const next = session.request({op:'ipc',method:'send',channel:'next'});
  const sent = JSON.parse(socket.frames.at(-1));
  session.reply({id:sent.id,value:true},value=>value);
  assert.equal(await next,true);
  session.close();
  const outcomes = await all;
  assert.equal(outcomes[0].reason.message,'bad reply');
  assert.equal(outcomes.filter(x=>x.status==='rejected').length,4096);
});

test('发现缺帧后恢复上次序号，不越过缺口交付后续消息', async t => {
  const page = await browser(t);
  page.socket.handshake();
  for (const seq of [1,1,3,4]) page.socket.deliver(JSON.stringify({op:'frame',seq,value:seq}));
  assert.deepEqual(page.received,[1]);
  page.session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'),'1');
  page.socket.handshake();
  for (const seq of [2,3,4]) page.socket.deliver(JSON.stringify({op:'frame',seq,value:seq}));
  assert.deepEqual(page.received,[1,2,3,4]);
});

test('下行批次可按单帧确认，跳号后只重放缺失部分，批中后续帧不能越过缺口', async t => {
  const page = await browser(t);
  const { socket, session } = page;
  assert.equal(socket.url.searchParams.get('frames'), '1');
  socket.onopen();
  socket.deliver(JSON.stringify({op:'session',generation:'first',codec:'gzip1',frameBatch:true,ack:0}));
  session.send({value:'request'});
  const frame = seq => ({ op:'frame', seq, value:'item-' + seq });
  const group = items => JSON.stringify({op:'frames',items});
  socket.deliver(new Blob([gzipSync(group([frame(1), {op:'ack',ack:1}, frame(2)]))]));
  socket.deliver(group([frame(2), frame(3), frame(5), frame(4)]));
  await until(() => page.disconnected.length);
  assert.deepEqual(page.received, ['item-1','item-2','item-3']);
  session.connect();
  assert.equal(page.socket.url.searchParams.get('resume'),'3');
  page.socket.handshake();
  assert.deepEqual(page.socket.frames, []);
  page.socket.deliver(JSON.stringify(frame(4)));
  assert.equal(page.received.at(-1),'item-4');
});

test('未协商、超限及嵌套批次均不推进确认位置，重连降级使用原协议', async t => {
  for (const [enabled, count, nested] of [[false,2,false],[true,33,false],[true,2,true]]) {
    const page=await browser(t);
    const { socket, session }=page;
    socket.onopen();
    socket.deliver(JSON.stringify({op:'session',generation:'first',codec:'gzip1',frameBatch:enabled,ack:0}));
    const items=Array.from({length:count},(_,i)=>({op:'frame',seq:i+1,value:i}));
    if(nested) items[1]={op:'frames',items:[]};
    socket.deliver(JSON.stringify({op:'frames',items}));
    assert.deepEqual(page.received,[]);
    assert.equal(page.disconnected.length,1);
    session.connect();
    assert.equal(page.socket.url.searchParams.get('resume'),'0');
    assert.equal(page.socket.url.searchParams.has('frames'),false);
  }
});
