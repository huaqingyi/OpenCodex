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

test('启动时仅收起覆盖手机聊天的面板一次，尊重已做的选择与宽屏', async () => {
  let handler, clicks = 0, width = 230;
  const toggle = {click() { clicks++; }, getBoundingClientRect: () => ({width:28})};
  const pane = {getBoundingClientRect: () => ({left:390-width,right:390,width,height:680})};
  const { module, context } = await loadModule('../../src/browser/startup-layout.mjs', {
    innerWidth: 390,innerHeight: 844,location: new URL('https://test.invalid/c/id'),URLSearchParams,
    __ocSettings: { enhancements: { mobileOptimization: true } },
    document: {
      addEventListener(name,fn) { handler = fn; },
      querySelector(s) { return s.startsWith('button') ? toggle : pane; }
    }
  });
  const reveal = module.startupLayout('/c/id',{});
  reveal();
  assert.equal(clicks,0);
  width = 390;
  reveal(); reveal();
  assert.equal(clicks,1);
  const manual = module.startupLayout('/c/id',{});
  handler({isTrusted:true,target:{closest: () => toggle}});
  manual();
  context.innerWidth = width = 1440;
  module.startupLayout('/c/id',{})();
  context.innerWidth = width = 390;
  context.__ocSettings.enhancements.mobileOptimization = false;
  module.startupLayout('/c/id',{})();
  assert.equal(clicks,1);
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

test('草稿目标须与本地活动会话一致，排除侧面板、工作区切换和已卸载的侧栏', async () => {
  const id = '00112233-4455-6677-8899-aabbccddeeff';
  const path = '/c/'+id;
  const location = new URL('https://example.com'+path);
  const rows = [{dataset:{appActionSidebarThreadHostId:'local',appActionSidebarThreadId:'local:'+id}}];
  const { module } = await loadModule('../../src/browser/startup-layout.mjs', {
    location, URLSearchParams, document:{querySelectorAll:()=>rows,querySelector:()=>null}
  });
  const editor = {closest:()=>null};
  assert.equal(module.matchesThread(path,editor),true);
  assert.equal(module.matchesThread(path,{closest:()=>({})}),false);
  rows[0].dataset.appActionSidebarThreadHostId='other';
  assert.equal(module.matchesThread(path,editor),false);
  rows.length=0;
  assert.equal(module.matchesThread(path,editor),false);
  location.pathname='/';
  assert.equal(module.matchesThread('/',editor),true);
  location.search='?oc_path=%2Fsettings';
  assert.equal(module.matchesThread('/',editor),false);
});
