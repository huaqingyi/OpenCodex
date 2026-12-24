import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './fixtures/module.mjs';
import { createGraphCodec } from '../src/bridge/graph.mjs';

// 启动快照与普通 IPC 共用编解码器。只有同一参数的第一次同步请求可以命中。
test('启动信息仅复用一次，参数不符或后续请求继续读宿主', async () => {
  const codec = createGraphCodec(), calls = [], observed = [];
  const { module } = await loadModule('../../src/browser/messages.mjs', {
    __ocBootInfo: codec.pack({ source: 'fresh' }),
    XMLHttpRequest: class {
      open(method, _, async) { assert.equal(async,false); }
      setRequestHeader() {}
      send(body) {
        calls.push(JSON.parse(body).channel);
        this.responseText = JSON.stringify({ value: codec.pack({ source:'host' }) });
      }
    }
  });
  const { request } = module.createMessages({
    transport: { id:'web' }, ports: { codec }, effects: { observe: v => observed.push(v.source) }
  });
  const channel = 'codex_desktop:get-preload-bootstrap-info';
  for (const args of [[true], [false], [false]]) request('sendSync', channel, args, true);
  assert.deepEqual(calls, [channel,channel]);
  assert.deepEqual(observed, ['host','fresh','host']);
});

test('UTF-8 桌面流还原全部字节，共享缓冲区和非零偏移量保持不变', () => {
  const codec = createGraphCodec();
  const text = '\uFEFF一行💡\r\n'.repeat(12000);
  const buffer = new TextEncoder().encode(text).buffer;
  const graph = codec.pack({ buffer, view: new Uint8Array(buffer,3,20) });
  const node = graph.table.find(n => n[0] === 'bytes');
  node.splice(0,2,'utf8',text);
  const restored = codec.unpack(graph);
  assert.deepEqual(restored.buffer,buffer);
  assert.equal(restored.buffer,restored.view.buffer);
  assert.equal(restored.view.byteOffset,3);
  assert.equal(restored.view.length,20);
});
