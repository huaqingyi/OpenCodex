import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForChat } from '../gateway/pages/wait-for-chat.js';
import { hostBusy } from '../src/enhancements/history-reader/release.mjs';

const id = '00112233-4455-6677-8899-aabbccddeeff';
const free = {threads:[{id,state:'notLoaded'}]};
const tick = () => new Promise(resolve => setImmediate(resolve));

// 故意让网络忽略取消信号，确认迟到的响应不会在用户切换页面后继续导航。
function reader() {
  const button = { setAttribute(){} }, requests = [], navigated = [];
  let visible = true;
  const control = waitForChat({
    id, button, label: zh => zh,
    visible:() => visible,
    open: path => navigated.push(path),
    expired:() => navigated.push('reload'),
    post(path, body, controller) {
      assert.equal(path, '/oc/history/read');
      assert.deepEqual(body, {threadIds:[id]});
      return new Promise(resolve => requests.push({resolve, signal:controller.signal}));
    }
  });
  control.update({otherWriter:true});
  return {button, requests, navigated, control, show(value) { visible = value; control.visibility(); }};
}

test('用户取消、页面隐藏、重新打开时只采纳当前的索引结果', async () => {
  const {button, requests, navigated, show} = reader();
  assert.equal(requests.length,0);
  button.onclick();
  button.onclick();
  assert.equal(requests[0].signal.aborted,true);
  requests[0].resolve(free);
  await tick();
  assert.deepEqual(navigated,[]);
  button.onclick();
  show(false);
  requests[1].resolve(free);
  await tick();
  assert.deepEqual(navigated,[]);
  show(true);
  requests[2].resolve(free);
  await tick();
  assert.deepEqual(navigated,['/c/' + id]);
});

test('锁仍存在、状态未知、账号已经切换时不能进入完整聊天', async () => {
  for (const thread of [{id,otherWriter:true,state:'notLoaded'},{id},{id,state:'systemError'},{id:'elsewhere'}]) {
    const {button, requests, navigated, control} = reader();
    button.onclick();
    requests[0].resolve({threads:[thread]});
    await tick();
    control.reset();
    assert.deepEqual(navigated,thread.id === id ? [] : ['reload']);
  }
});

test('桌面选中、未结束的网页和仍在处理的 RPC 均阻止退订', t => {
  const peers = {live:true, clients:0, waiting:0};
  const selected = [];
  // 在本测试的独立环境模拟桌面路由与侧栏。
  Object.assign(globalThis,{__ocRpc:{inspect:()=>peers},
    location:{pathname:'/',hash:'',search:''},document:{body:{},querySelectorAll:()=>selected}});
  t.after(()=>{ for (const key of ['__ocRpc','document','location']) delete globalThis[key]; });
  assert.equal(hostBusy(id),false);
  for (const key of ['clients','waiting','nativeBroken']) {
    peers[key] = 1;
    assert.equal(hostBusy(id),true);
    peers[key] = 0;
  }
  location.pathname = '/local/' + id;
  assert.equal(hostBusy(id),true);
  location.pathname = '/';
  selected.push({dataset:{appActionSidebarThreadId:'local:' + id}});
  assert.equal(hostBusy(id),true);
});
