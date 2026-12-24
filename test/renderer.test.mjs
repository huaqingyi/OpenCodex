import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { MessageChannel, MessagePort } from 'node:worker_threads';
import { createGraphCodec } from '../src/bridge/graph.mjs';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

test('通用 IPC 透传、同号端口隔离及本地事件保留', async () => {
  const frames = [],
    connections = [],
    listeners = new Map();
  let localCount = 0;
  const original = () => {
    localCount++;
    return true;
  };
  const ipc = { emit: original, invoke: async (channel, ...args) => ({ channel, args }) };
  const window = {
    location: { origin: 'app://-' },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
    postMessage: (data, origin, ports) => {
      if (data.action === 'attach') connections.push({ data, port: ports[0] });
    }
  };
  const context = vm.createContext({
    window,
    location: window.location,
    ipc,
    codecFactory: createGraphCodec,
    MessageChannel,
    MessagePort,
    setTimeout,
    clearTimeout,
    __ocNative: (value) => frames.push(JSON.parse(value))
  });
  // 通过正式入口验证编解码器与 renderer 的装配。
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/bridge/entries/renderer.mjs', import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'OpenCodexRenderer'
  });
  vm.runInContext(outputFiles[0].text + `;OpenCodexRenderer.install(ipc,'test-marker')`, context);
  const wire = createGraphCodec(
    () => 'same-port',
    () => {
      throw Error('Unexpected port');
    }
  );
  const channel = new MessageChannel();
  try {
    for (const client of ['a', 'b'])
      await context.__ocRenderer.receive({
        client,
        op: 'ipc',
        method: 'postMessage',
        channel: 'codex_desktop:connect-app-host',
        body: wire.pack([null, [channel.port1]])
      });
    // 批次只在所属客户端的端口空间内处理，跳过过期端口和非端口调用。
    const posted = [], other = [];
    connections[0].port.onmessage = event => posted.push(event.data);
    connections[1].port.onmessage = event => other.push(event.data);
    const portItem = value => ({ op:'port', key:'same-port', body:wire.pack(value) });
    await context.__ocRenderer.receive({ client:'a', op:'ports', items:[
      portItem(1), { ...portItem(2), key:'expired' }, { op:'release', client:'b' }, { ...portItem(3), client:'b' }
    ] });
    await assert.rejects(context.__ocRenderer.receive({client:'a',op:'ports',items:Array(65).fill(portItem(0))}));
    const scopes = [];
    ipc.send = (channel, value) => {
      if (value === 2) throw Error('scope error');
      scopes.push([channel, value]);
    };
    const reports = await context.__ocRenderer.receive({
      client:'a', op:'scopes', items:[1,2,3].map(n => wire.pack([n]))
    });
    assert.deepEqual(wire.unpack(reports), [null, 'scope error', null]);
    assert.deepEqual(scopes, [['sentry-ipc.scope',1], ['sentry-ipc.scope',3]]);
    await assert.rejects(context.__ocRenderer.receive({client:'a',op:'scopes',items:Array(65).fill(null)}));
    connections[0].port.postMessage('a-only');
    connections[1].port.postMessage('b-only');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      frames
        .filter((x) => x.op === 'port')
        .map((x) => [x.client, wire.unpack(x.body)])
        .sort(),
      [
        ['a', 'a-only'],
        ['b', 'b-only']
      ]
    );
    assert.deepEqual(posted, [1, 3]);
    assert.deepEqual(other, []);
    const result = await context.__ocRenderer.receive({
      client: 'a',
      op: 'ipc',
      method: 'invoke',
      channel: 'future-v99',
      body: wire.pack([{ unknown: true }])
    });
    assert.deepEqual(wire.unpack(result), { channel: 'future-v99', args: [{ unknown: true }] });
    ipc.emit('future-event', { ports: [] }, 'payload');
    assert.equal(localCount, 1);
    assert.equal(frames.filter((x) => x.channel === 'future-event').length, 2);
    // 同一无端口广播只读一次，客户端仍分别收到等价且独立的消息。
    let reads = 0;
    ipc.emit('shared-event', {ports:[]}, {get value() { return ++reads; }});
    assert.equal(reads, 1);
    assert.deepEqual(frames.filter(x => x.channel === 'shared-event')
      .map(x => [x.client, wire.unpack(x.body)]), [['a',[{value:1}]], ['b',[{value:1}]]]);
    await context.__ocRenderer.receive({ client: 'a', op: 'release' });
    connections[1].port.postMessage('survives');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(frames.at(-1).client, 'b');
    listeners.get('message')({
      isTrusted: false,
      source: window,
      origin: 'app://-',
      data: { type: 'mcp-response', message: { id: 'old-port' } }
    });
    assert.equal(frames.at(-1).channel, 'codex_desktop:message-for-view');
    context.__ocRenderer.dispose();
    assert.equal(ipc.emit, original);
    assert.equal(context.__ocRenderer.inspect().clients.length, 0);
    assert.throws(() => context.__ocRenderer.renew(), /失效/);
    assert.equal(listeners.size, 0);
  } finally {
    context.__ocRenderer.dispose();
    channel.port1.close();
    channel.port2.close();
    for (const item of connections) item.port.close();
  }
});
